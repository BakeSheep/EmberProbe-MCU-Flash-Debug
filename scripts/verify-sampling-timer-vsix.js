"use strict";

const path = require("path");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const yauzl = require("yauzl");
const { KOFFI_FILES, KOFFI_BINARIES } = require("./sampling-timer-package");
const { includesPlatformFile } = require("./platform-vsix");

const XR_DAP_LIBRARIES = ["win32-x64/xrdap_ffi.dll", "linux-x64/libxrdap_ffi.so"];
const KOFFI_PLATFORM_DIR = "dist/sampling-timer/node_modules/@koromix/";
const REQUIRED = [
    ...[...KOFFI_FILES, ...KOFFI_BINARIES].map((name) => `extension/dist/sampling-timer/node_modules/${name}`),
    "extension/THIRD_PARTY_NOTICES.md",
    ...["manifest.json", "LICENSE", "THIRD_PARTY_LICENSES.txt", ...XR_DAP_LIBRARIES].map(
        (name) => `extension/resources/xrdap/${name}`
    )
];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function selectRequired(
    target = "",
    { hostKoffiOnly = false, hostPlatform = `${process.platform}-${process.arch}` } = {}
) {
    return REQUIRED.filter((name) => {
        const relative = name.slice("extension/".length);
        if (target) return includesPlatformFile(relative, target);
        if (hostKoffiOnly && relative.startsWith(KOFFI_PLATFORM_DIR))
            return relative.startsWith(`${KOFFI_PLATFORM_DIR}koffi-${hostPlatform}/`);
        return true;
    });
}

async function verifySamplingTimerVsix(file, root = path.resolve(__dirname, ".."), target = "", options = {}) {
    const { artifactFiles } = JSON.parse(fs.readFileSync(path.join(root, "resources/xrdap/manifest.json"), "utf8"));
    const required = selectRequired(target, options);
    const expected = new Map();
    for (const name of required) {
        const local = path.resolve(root, name.slice("extension/".length));
        const pinned = artifactFiles[name.replace(/^extension\/resources\/xrdap\//, "")]?.sha256;
        if (
            XR_DAP_LIBRARIES.some((library) => name === `extension/resources/xrdap/${library}`) &&
            !/^[a-f0-9]{64}$/.test(pinned || "")
        )
            throw new Error(`Missing XR-DAP hash: ${name}`);
        const hash = sha256(fs.readFileSync(local));
        if (pinned && pinned !== hash) throw new Error(`XR-DAP resource hash mismatch: ${name}`);
        expected.set(name, hash);
    }
    const zip = await new Promise((resolve, reject) =>
        yauzl.open(file, { lazyEntries: true }, (error, opened) => (error ? reject(error) : resolve(opened)))
    );
    const found = new Set();
    try {
        await new Promise((resolve, reject) => {
            zip.on("error", reject);
            zip.on("end", resolve);
            zip.on("entry", (entry) => {
                if (!expected.has(entry.fileName)) return zip.readEntry();
                if (found.has(entry.fileName)) return reject(new Error(`Duplicate VSIX entry: ${entry.fileName}`));
                zip.openReadStream(entry, (error, stream) => {
                    if (error) return reject(error);
                    const hash = createHash("sha256");
                    stream.on("data", (chunk) => hash.update(chunk));
                    stream.on("error", reject);
                    stream.on("end", () => {
                        if (hash.digest("hex") !== expected.get(entry.fileName))
                            return reject(new Error(`VSIX bytes differ: ${entry.fileName}`));
                        found.add(entry.fileName);
                        zip.readEntry();
                    });
                });
            });
            zip.readEntry();
        });
    } finally {
        zip.close();
    }
    for (const name of required)
        if (!found.has(name)) throw new Error(`VSIX is missing native sampling dependency or provenance: ${name}`);
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const hostKoffiOnly = args.includes("--host");
    const positional = args.filter((arg) => !arg.startsWith("-"));
    verifySamplingTimerVsix(path.resolve(positional[0] || "dist/emberprobe.vsix"), undefined, positional[1] || "", {
        hostKoffiOnly
    })
        .then(() => console.log("Koffi and XR-DAP resources verified in VSIX"))
        .catch((error) => {
            console.error(error);
            process.exitCode = 1;
        });
}

module.exports = { verifySamplingTimerVsix, selectRequired, REQUIRED };
