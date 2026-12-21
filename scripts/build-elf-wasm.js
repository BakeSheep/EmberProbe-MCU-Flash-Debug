"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const MAX_MEMORY_PAGES = 8192; // 512 MiB of linear memory, separate from the Worker V8 heap.
const WASM_TARGET = "wasm32-unknown-unknown";
const WASM_FILE = "emberprobe_elf_wasm.wasm";

function listRustFiles(dir) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...listRustFiles(full));
        else if (entry.isFile() && entry.name.endsWith(".rs")) out.push(full);
    }
    return out;
}

function sourceSha256(root = path.resolve(__dirname, "..")) {
    const fixed = [
        path.join(root, "scripts", "build-elf-wasm.js"),
        path.join(root, "native", "elf-core", "Cargo.toml"),
        path.join(root, "native", "elf-wasm", "Cargo.toml"),
        path.join(root, "native", "elf-wasm", "Cargo.lock")
    ];
    const files = [
        ...fixed.filter((f) => fs.existsSync(f)),
        ...listRustFiles(path.join(root, "native", "elf-core", "src")),
        ...listRustFiles(path.join(root, "native", "elf-wasm", "src"))
    ]
        .map((f) => ({ rel: path.relative(root, f).replace(/\\/g, "/"), abs: f }))
        .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    const hash = crypto.createHash("sha256");
    for (const { rel, abs } of files) {
        const normalized = fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
        hash.update(rel);
        hash.update("\0");
        hash.update(normalized, "utf8");
        hash.update("\0");
    }
    return hash.digest("hex");
}

function notices(metadata) {
    const sections = [];
    for (const entry of metadata.packages) {
        if (entry.name === "emberprobe-elf-wasm" || entry.name === "emberprobe-elf-core") continue;
        const root = path.dirname(entry.manifest_path);
        sections.push(
            `\n${entry.name} ${entry.version}\nLicense: ${entry.license || "see license file"}\n${entry.repository || ""}\n`
        );
        const candidates = fs
            .readdirSync(root)
            .filter((name) => /^(?:licen[cs]e|copying|notice)(?:[._-]|$)/i.test(name));
        if (entry.license_file) candidates.push(entry.license_file);
        for (const name of [...new Set(candidates)].sort()) {
            const file = path.resolve(root, name);
            const relative = path.relative(root, file);
            if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("License path escapes package");
            const stat = fs.statSync(file);
            if (!stat.isFile()) continue;
            if (stat.size > 1024 * 1024) throw new Error("License file exceeds its byte budget");
            sections.push(`--- ${name} ---\n${fs.readFileSync(file, "utf8")}\n`);
        }
    }
    return "EmberProbe ELF/DWARF/HEX WebAssembly parser dependency notices\n" + sections.join("\n").trimEnd() + "\n";
}

function build({ root = path.resolve(__dirname, ".."), cargo = process.env.CARGO || "cargo", run = spawnSync } = {}) {
    const manifest = path.join(root, "native", "elf-wasm", "Cargo.toml");
    const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
    const flags = [
        "--remap-path-prefix=" + root + "=/emberprobe",
        "--remap-path-prefix=" + cargoHome + "=/cargo",
        "-Clink-arg=--max-memory=" + MAX_MEMORY_PAGES * 65536
    ];
    const result = run(
        cargo,
        ["build", "--release", "--locked", "--target", WASM_TARGET, "--manifest-path", manifest],
        {
            cwd: root,
            env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
            stdio: "inherit",
            windowsHide: true
        }
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`ELF WASM build failed (${result.status})`);

    const targetDir = path.resolve(root, process.env.CARGO_TARGET_DIR || "native/elf-wasm/target");
    const source = path.join(targetDir, WASM_TARGET, "release", WASM_FILE);
    const output = path.join(root, "resources", "elf-wasm");
    fs.mkdirSync(output, { recursive: true });
    fs.copyFileSync(source, path.join(output, WASM_FILE));

    const bytes = fs.readFileSync(source);
    const identity = {
        protocol: 1,
        target: WASM_TARGET,
        file: WASM_FILE,
        size: bytes.length,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        sourceSha256: sourceSha256(root)
    };
    fs.writeFileSync(path.join(output, "manifest.json"), JSON.stringify(identity, null, 2) + "\n");

    const metadata = run(
        cargo,
        [
            "metadata",
            "--locked",
            "--filter-platform",
            WASM_TARGET,
            "--format-version",
            "1",
            "--manifest-path",
            manifest
        ],
        {
            cwd: root,
            encoding: "utf8",
            maxBuffer: 32 * 1024 * 1024,
            windowsHide: true
        }
    );
    if (metadata.error || metadata.status !== 0) throw metadata.error || new Error("Cargo license metadata failed");
    fs.writeFileSync(path.join(output, "THIRD_PARTY_NOTICES.txt"), notices(JSON.parse(metadata.stdout)));
    console.log(`ELF WASM staged: ${output} (${bytes.length} bytes)`);
    return output;
}

if (require.main === module) {
    try {
        build();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { build, notices, sourceSha256, WASM_FILE, WASM_TARGET, MAX_MEMORY_PAGES };
