"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DARWIN_FILES, sha256 } = require("./openocd-bundle");
const checker = require("../src/openocdChecker");
const { OpenOcdStatusService } = require("../src/services/openocdStatusService");
const manifest = require("../resources/openocd-targets-manifest.json");

function verifyLibraries(root, binary) {
    const libraries = DARWIN_FILES.filter((name) => name.endsWith(".dylib"));
    const allowed = new Set(libraries.map((name) => `@executable_path/../${name}`));
    for (const name of [binary, ...libraries]) {
        const file = path.join(root, name);
        assert.equal(execFileSync("/usr/bin/lipo", ["-archs", file], { encoding: "utf8" }).trim(), "arm64");
        execFileSync("/usr/bin/codesign", ["--verify", "--strict", file]);
        const listing = execFileSync("/usr/bin/otool", ["-L", file], { encoding: "utf8" });
        const links = listing
            .trim()
            .split("\n")
            .slice(1)
            .map((line) => line.trim().split(" (")[0]);
        assert.ok(links.length, listing);
        for (const link of links) {
            assert.ok(allowed.has(link) || /^\/(usr\/lib|System\/Library)\//.test(link), `${name}: ${link}`);
        }
        if (name === binary) for (const link of allowed) assert.ok(links.includes(link), link);
    }
}

async function smoke(directory) {
    const archive = manifest.archives.find((entry) => entry.platform === "darwin-arm64");
    const storage = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "OpenOCD smoke ")));
    const context = {
        asAbsolutePath: (name) => path.resolve(directory, name),
        globalStorageUri: { fsPath: storage }
    };
    try {
        const tarball = context.asAbsolutePath(`resources/${archive.file}`);
        assert.equal(sha256(fs.readFileSync(tarball)), archive.sha256);
        const status = new OpenOcdStatusService({ checker, context, onStatus() {} });
        const binary = await status.resolve("openocd", false);
        const root = path.join(storage, "emberprobe", `openocd-darwin-arm64-${archive.sha256}`);
        assert.equal(binary, path.join(root, archive.binary), JSON.stringify(status.status));
        assert.equal(sha256(fs.readFileSync(binary)), archive.binarySha256);
        verifyLibraries(root, archive.binary);
        for (const target of ["stm32c5x.cfg", "geehy/apm32f4x.cfg"]) {
            const result = spawnSync(
                binary,
                [
                    "-c",
                    "noinit",
                    "-f",
                    "interface/cmsis-dap.cfg",
                    "-c",
                    "transport select swd",
                    "-f",
                    "target/" + target,
                    "-c",
                    "echo EP_TARGET=[target names]",
                    "-c",
                    "shutdown"
                ],
                { encoding: "utf8", timeout: 10000, cwd: storage }
            );
            assert.ifError(result.error);
            const log = result.stdout + result.stderr;
            assert.equal(result.status, 0, log);
            assert.match(log, /EP_TARGET=\S+/);
        }
        const external = path.join(storage, "external-openocd");
        fs.writeFileSync(external, '#!/bin/sh\necho "Open On-Chip Debugger 0.12.0"\n', { mode: 0o755 });
        assert.equal(await status.resolve(external, false), external);
        console.log(`${directory}: verified bundled Apple Silicon OpenOCD, dependencies, noinit and external override`);
    } finally {
        fs.rmSync(storage, { recursive: true, force: true });
    }
}

async function main() {
    assert.equal(`${process.platform}-${process.arch}`, "darwin-arm64");
    const directories = process.argv.slice(2);
    assert.equal(directories.length, 2, "Pass the unpacked VSIX and CLion runtime roots");
    for (const directory of directories) await smoke(directory);
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
