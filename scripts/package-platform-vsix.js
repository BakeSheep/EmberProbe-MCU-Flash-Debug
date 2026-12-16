"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const yauzl = require("yauzl");
const yazl = require("yazl");
const { RELEASE_VSIX_TARGETS, includesPlatformFile, verifyPlatformContents } = require("./platform-vsix");
const { VSCE_PACKAGE } = require("./publish-store");
const { verify: verifyProbeRs, verifyVsix: verifyProbeRsVsix } = require("./verify-probe-rs");
const { verifyOpenOcdVsix } = require("./verify-openocd-vsix");
const { expectedFiles: driverFiles, verifyVsix: verifyDriverVsix } = require("./verify-driver-helper");
const { verifySamplingTimerVsix } = require("./verify-sampling-timer-vsix");
const { verifyStlVsix } = require("./verify-stl-vsix");
const { verify: verifyElfWasm, verifyVsix: verifyElfWasmVsix } = require("./verify-elf-wasm");

const ROOT = path.resolve(__dirname, "..");
const PROBE_RS_ROOT = path.join(ROOT, "resources/probe-rs");

function runNpm(args, cwd) {
    const npm = process.env.npm_execpath;
    if (!npm) throw new Error("Run the platform build with npm run package:platforms");
    execFileSync(process.execPath, [npm, ...args], { cwd, stdio: "inherit" });
}

function stagePlatform(manifest, stage, target) {
    fs.mkdirSync(stage);
    for (const match of fs.globSync(manifest.files, { cwd: ROOT })) {
        const file = match.split(path.sep).join("/");
        const source = path.join(ROOT, file);
        if (!includesPlatformFile(file, target) || !fs.statSync(source).isFile()) continue;
        const destination = path.join(stage, file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(source, destination);
    }
    // All stages use the same bundle. VSCE can package this directory without another prepublish build.
    const scripts = { ...manifest.scripts };
    delete scripts["vscode:prepublish"];
    fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ ...manifest, scripts }, null, 2) + "\n");
}

async function restoreUnixMode(file, helper) {
    // VSCE obtains modes from the staging filesystem, which cannot supply Unix execute bits on Windows.
    const source = await yauzl.openPromise(file, { autoClose: false });
    const destination = file + ".mode";
    const output = new yazl.ZipFile();
    const written = pipeline(output.outputStream, fs.createWriteStream(destination));
    written.catch(() => {});
    try {
        for await (const entry of source.eachEntry()) {
            const mode = entry.fileName === `extension/${helper}` ? 0o100755 : entry.externalFileAttributes >>> 16;
            output.addReadStreamLazy(
                entry.fileName,
                { mode, mtime: entry.getLastModDate(), size: entry.uncompressedSize },
                (callback) => source.openReadStream(entry, callback)
            );
        }
        output.end();
        await written;
    } catch (error) {
        output.outputStream.destroy();
        await written.catch(() => {});
        throw error;
    } finally {
        source.close();
    }
    fs.renameSync(destination, file);
}

async function packagePlatform(manifest, stageRoot, target, driver) {
    const stage = path.join(stageRoot, target);
    const file = path.join(stageRoot, `emberprobe-${target}.vsix`);
    const helper = `resources/probe-rs/${target}/emberprobe-probe-rs`;
    stagePlatform(manifest, stage, target);
    if (target !== "win32-x64" && process.platform !== "win32") fs.chmodSync(path.join(stage, helper), 0o755);
    runNpm(
        [
            "exec",
            "--yes",
            `--package=${VSCE_PACKAGE}`,
            "--",
            "vsce",
            "package",
            "--no-dependencies",
            "--allow-unused-files-pattern",
            "--target",
            target,
            "--out",
            file
        ],
        stage
    );
    if (target !== "win32-x64" && process.platform === "win32") await restoreUnixMode(file, helper);
    await verifyPlatformContents(file, target, manifest);
    await verifyStlVsix(file);
    await verifyElfWasmVsix(file);
    await verifyProbeRsVsix(file, PROBE_RS_ROOT, true, target);
    await verifyOpenOcdVsix(file, ROOT, target);
    await verifySamplingTimerVsix(file, ROOT, target);
    if (target === "win32-x64") await verifyDriverVsix(file, driver);
    return file;
}

async function main() {
    const output = path.resolve(process.argv[2] || path.join(ROOT, "dist"));
    const manifest = require("../package.json");
    verifyElfWasm(undefined, { checkSources: true });
    verifyProbeRs(PROBE_RS_ROOT, true);
    const driver = driverFiles();
    runNpm(["run", "bundle"], ROOT);
    fs.mkdirSync(output, { recursive: true });
    const stageRoot = fs.mkdtempSync(path.join(output, ".platform-vsix-"));
    try {
        const packages = [];
        for (const target of RELEASE_VSIX_TARGETS)
            packages.push(await packagePlatform(manifest, stageRoot, target, driver));
        for (const file of packages) {
            const destination = path.join(output, path.basename(file));
            fs.renameSync(file, destination);
            console.log(`Verified ${path.basename(destination)} (${fs.statSync(destination).size} bytes)`);
        }
    } finally {
        fs.rmSync(stageRoot, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
