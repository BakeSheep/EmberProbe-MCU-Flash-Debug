"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { sourceSha256, WASM_FILE, WASM_TARGET, MAX_MEMORY_PAGES } = require("./build-elf-wasm");

const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_ROOT = path.resolve(REPO_ROOT, "resources/elf-wasm");

// WebAssembly.Module has already validated section boundaries and unsigned LEB128 values.
// Read the memory declaration without allocating or growing an instance.
function verifyMemoryLimit(bytes) {
    let cursor = 8;
    function readUnsigned() {
        let value = 0;
        for (let shift = 0; shift < 35; shift += 7) {
            const byte = bytes[cursor++];
            value += (byte & 127) * 2 ** shift;
            if (!(byte & 128)) return value;
        }
        throw new Error("Invalid WASM integer");
    }
    while (cursor < bytes.length) {
        const id = bytes[cursor++];
        const size = readUnsigned();
        if (id === 5) {
            // One unshared wasm32 memory with an explicit maximum.
            if (readUnsigned() === 1 && readUnsigned() === 1) {
                readUnsigned();
                if (readUnsigned() === MAX_MEMORY_PAGES) return;
            }
            break;
        }
        cursor += size;
    }
    throw new Error("Invalid ELF WASM memory limit");
}

function verify(root = DEFAULT_ROOT, { checkSources = false, repoRoot = REPO_ROOT } = {}) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
    const bytes = fs.readFileSync(path.join(root, WASM_FILE));
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    if (
        manifest.protocol !== 1 ||
        manifest.target !== WASM_TARGET ||
        manifest.file !== WASM_FILE ||
        manifest.size !== bytes.length ||
        manifest.sha256 !== digest
    )
        throw new Error("Invalid ELF WASM identity");
    if (checkSources) {
        const expectedSource = sourceSha256(repoRoot);
        if (!manifest.sourceSha256 || manifest.sourceSha256 !== expectedSource)
            throw new Error("Stale ELF WASM artifact: run `npm run build:elf-wasm` to rebuild from Rust sources");
    }
    if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d)
        throw new Error("Invalid ELF WASM magic header");
    const mod = new WebAssembly.Module(bytes);
    if (WebAssembly.Module.imports(mod).length !== 0)
        throw new Error("ELF WASM module must have zero external host imports");
    verifyMemoryLimit(bytes);
    if (!fs.statSync(path.join(root, "THIRD_PARTY_NOTICES.txt")).size)
        throw new Error("ELF WASM dependency notices missing");
    return manifest;
}

async function verifyVsix(file, root = DEFAULT_ROOT) {
    verify(root);
    const expected = new Map();
    for (const name of [WASM_FILE, "manifest.json", "THIRD_PARTY_NOTICES.txt"]) {
        const digest = crypto
            .createHash("sha256")
            .update(fs.readFileSync(path.join(root, name)))
            .digest("hex");
        expected.set(`extension/resources/elf-wasm/${name}`, digest);
    }
    const zip = await new Promise((resolve, reject) =>
        require("yauzl").open(file, { lazyEntries: true }, (error, opened) => (error ? reject(error) : resolve(opened)))
    );
    try {
        await new Promise((resolve, reject) => {
            zip.on("error", reject);
            zip.on("end", resolve);
            zip.on("entry", (entry) => {
                const digest = expected.get(entry.fileName);
                if (!digest) return zip.readEntry();
                zip.openReadStream(entry, (error, stream) => {
                    if (error) return reject(error);
                    const hash = crypto.createHash("sha256");
                    stream.on("error", reject);
                    stream.on("data", (bytes) => hash.update(bytes));
                    stream.on("end", () => {
                        if (hash.digest("hex") !== digest)
                            return reject(new Error(`VSIX ELF WASM hash mismatch: ${entry.fileName}`));
                        expected.delete(entry.fileName);
                        zip.readEntry();
                    });
                });
            });
            zip.readEntry();
        });
        if (expected.size) throw new Error(`VSIX ELF WASM files missing: ${[...expected.keys()].join(", ")}`);
    } finally {
        zip.close();
    }
}

if (require.main === module) {
    (async () => {
        const args = process.argv.slice(2);
        const checkSources = args.includes("--check-sources");
        const vsix = args.find((arg) => !arg.startsWith("--"));
        const manifest = verify(DEFAULT_ROOT, { checkSources });
        if (vsix) await verifyVsix(vsix, DEFAULT_ROOT);
        console.log(`Verified ELF WASM: ${manifest.file} (${manifest.sha256.slice(0, 12)})`);
    })().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { verify, verifyVsix };
