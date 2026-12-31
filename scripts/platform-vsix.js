"use strict";

const assert = require("node:assert/strict");
const { text } = require("node:stream/consumers");
const { openOcdSourceUrl } = require("./release-assets");
const { KOFFI_FILES, KOFFI_BINARIES } = require("./sampling-timer-package");

const RELEASE_VSIX_TARGETS = ["win32-x64", "linux-x64", "darwin-arm64"];
const RELEASE_VSIX_PATHS = RELEASE_VSIX_TARGETS.map((target) => `dist/emberprobe-${target}.vsix`);
const TIMER_ROOT = "dist/sampling-timer/node_modules/";

function includesPlatformFile(file, target) {
    if (/^resources\/openocd-[^/]+\.tar\.gz$/.test(file))
        return target !== "darwin-arm64" && file === `resources/openocd-${target}.tar.gz`;
    if (file.startsWith("resources/probe-rs/")) return file.startsWith(`resources/probe-rs/${target}/`);
    if (file.startsWith("resources/driver-helper/"))
        return target === "win32-x64" && file.startsWith("resources/driver-helper/win32-x64/");
    if (/^resources\/xrdap\/[^/]+\//.test(file))
        return target !== "darwin-arm64" && file.startsWith(`resources/xrdap/${target}/`);
    if (file.startsWith("dist/sampling-timer/")) {
        if (!file.startsWith(TIMER_ROOT)) return false;
        const name = file.slice(TIMER_ROOT.length);
        return (
            KOFFI_FILES.includes(name) ||
            (name.startsWith(`@koromix/koffi-${target}/`) && KOFFI_BINARIES.includes(name))
        );
    }
    return true;
}

async function verifyPlatformContents(file, target, manifest) {
    const { XMLParser } = require("fast-xml-parser");
    const yauzl = require("yauzl");
    assert.ok(RELEASE_VSIX_TARGETS.includes(target), `Unknown VSIX platform: ${target}`);
    const zip = await yauzl.openPromise(file);
    const seen = new Set();
    let identity;
    let overview = "";
    try {
        for await (const entry of zip.eachEntry()) {
            const name = entry.fileName;
            assert.ok(!seen.has(name), `Duplicate VSIX entry: ${name}`);
            seen.add(name);
            if (name.startsWith("extension/")) {
                assert.ok(
                    includesPlatformFile(name.slice("extension/".length), target),
                    `Unexpected ${target} file: ${name}`
                );
            }
            if (name.toLowerCase() === "extension/readme.md") {
                assert.ok(entry.uncompressedSize < 1024 * 1024, "VSIX overview exceeds size limit");
                overview = await text(await zip.openReadStreamPromise(entry));
            }
            if (name === "extension.vsixmanifest") {
                assert.ok(entry.uncompressedSize < 1024 * 1024, "VSIX manifest exceeds size limit");
                const stream = await zip.openReadStreamPromise(entry);
                const chunks = [];
                for await (const chunk of stream) chunks.push(chunk);
                const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", processEntities: false });
                identity = xml.parse(Buffer.concat(chunks).toString("utf8"))?.PackageManifest?.Metadata?.Identity;
            }
        }
        assert.strictEqual(identity?.TargetPlatform, target, "VSIX target platform mismatch");
        assert.strictEqual(identity?.Id, manifest.name, "VSIX extension name mismatch");
        assert.strictEqual(identity?.Publisher, manifest.publisher, "VSIX publisher mismatch");
        assert.strictEqual(identity?.Version, manifest.version, "VSIX version mismatch");
        assert.ok(overview.includes(`](${openOcdSourceUrl(manifest.version)})`), "VSIX OpenOCD source link missing");
    } finally {
        zip.close();
    }
}

module.exports = { RELEASE_VSIX_TARGETS, RELEASE_VSIX_PATHS, includesPlatformFile, verifyPlatformContents };
