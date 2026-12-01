"use strict";

const assert = require("assert");
const { createHash } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const yazl = require("yazl");
const { verifySamplingTimerVsix, REQUIRED } = require("../scripts/verify-sampling-timer-vsix");

async function makeVsix(file, entries) {
    const zip = new yazl.ZipFile();
    for (const [name, bytes] of entries) zip.addBuffer(bytes, name);
    await new Promise((resolve, reject) => {
        const stream = fs.createWriteStream(file);
        zip.outputStream.on("error", reject);
        stream.on("error", reject);
        stream.on("finish", resolve);
        zip.outputStream.pipe(stream);
        zip.end();
    });
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-timer-vsix-"));
    try {
        const bytes = Buffer.from("fixture");
        const digest = createHash("sha256").update(bytes).digest("hex");
        const entries = new Map(REQUIRED.map((name) => [name, bytes]));
        const base = "extension/resources/xrdap/";
        const libraries = ["win32-x64/xrdap_ffi.dll", "linux-x64/libxrdap_ffi.so"];
        const artifactFiles = Object.fromEntries(libraries.map((name) => [name, { sha256: digest }]));
        entries.set(`${base}manifest.json`, Buffer.from(JSON.stringify({ artifactFiles })));
        for (const [name, content] of entries) {
            const local = path.join(dir, name.slice("extension/".length));
            fs.mkdirSync(path.dirname(local), { recursive: true });
            fs.writeFileSync(local, content);
        }
        const complete = path.join(dir, "complete.vsix");
        await makeVsix(complete, entries);
        await verifySamplingTimerVsix(complete, dir);
        const tampered = path.join(dir, "tampered.vsix");
        const linuxLibrary = `${base}${libraries[1]}`;
        await makeVsix(tampered, new Map(entries).set(linuxLibrary, Buffer.from("tampered")));
        await assert.rejects(verifySamplingTimerVsix(tampered, dir), /VSIX bytes differ/);
        const missing = path.join(dir, "missing.vsix");
        entries.delete(linuxLibrary);
        await makeVsix(missing, entries);
        await assert.rejects(verifySamplingTimerVsix(missing, dir), /VSIX is missing native sampling dependency/);
        fs.writeFileSync(path.join(dir, "resources/xrdap", libraries[1]), "wrong input");
        await assert.rejects(verifySamplingTimerVsix(complete, dir), /XR-DAP resource hash mismatch/);
        console.log("Windows and Linux native sampling VSIX content tests passed");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
