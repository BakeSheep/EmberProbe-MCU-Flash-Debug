"use strict";
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const tar = require("tar");
const { prepareTargets } = require("./probe-rs-targets");

const ARCHIVE = "probe-rs-0.32.0.crate";
const ARCHIVE_SHA256 = "b86561c00e5b857b2807ff4c41059666d8168aea45c180d02dceaa3d6df32f02";
const PATCHES = ["0001-cmsis-dap-read-interface-string.patch", "0002-configure-ahb-ap-cacheability.patch"];

function sha256(file) {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function run(command, args, cwd, env = process.env) {
    const result = spawnSync(command, args, { cwd, env, stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${args[0]} failed (${result.status})`);
}

function findArchive(cargoHome) {
    const cache = path.join(cargoHome, "registry", "cache");
    if (!fs.existsSync(cache)) return undefined;
    return fs
        .readdirSync(cache, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(cache, entry.name, ARCHIVE))
        .find((file) => fs.existsSync(file));
}

function sameSource(expected, cached) {
    if (!fs.lstatSync(cached, { throwIfNoEntry: false })?.isDirectory()) return false;
    const expectedEntries = fs.readdirSync(expected, { withFileTypes: true });
    const cachedEntries = new Map(fs.readdirSync(cached, { withFileTypes: true }).map((entry) => [entry.name, entry]));
    return (
        expectedEntries.length === cachedEntries.size &&
        expectedEntries.every((entry) => {
            const actual = cachedEntries.get(entry.name);
            const source = path.join(expected, entry.name);
            const destination = path.join(cached, entry.name);
            if (entry.isDirectory()) return actual?.isDirectory() && sameSource(source, destination);
            return (
                actual?.isFile() &&
                fs.statSync(source).size === fs.statSync(destination).size &&
                fs.readFileSync(source).equals(fs.readFileSync(destination))
            );
        })
    );
}

function applySourcePatch(staging, patch) {
    run("git", ["-c", "core.autocrlf=false", "apply", "--whitespace=error", patch], staging, {
        ...process.env,
        GIT_CEILING_DIRECTORIES: path.dirname(staging)
    });
}

function prepare({
    root = path.resolve(__dirname, ".."),
    cargo = process.env.CARGO || "cargo",
    cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo"),
    archiveSha256 = ARCHIVE_SHA256,
    patchSource = applySourcePatch,
    addTargets = prepareTargets
} = {}) {
    const native = path.join(root, "native", "probe-rs");
    const target = path.join(native, "target");
    const destination = path.join(target, "patched-probe-rs");
    let archive = findArchive(cargoHome);
    if (!archive) {
        run(cargo, ["info", "--registry", "crates-io", "probe-rs@0.32.0"], root, {
            ...process.env,
            CARGO_HOME: cargoHome
        });
        archive = findArchive(cargoHome);
    }
    if (!archive || sha256(archive) !== archiveSha256) throw new Error("Invalid probe-rs 0.32.0 source archive");

    fs.mkdirSync(target, { recursive: true });
    const staging = fs.mkdtempSync(path.join(target, "probe-rs-source-"));
    try {
        tar.x({ file: archive, cwd: staging, strip: 1, sync: true });
        for (const patch of PATCHES) patchSource(staging, path.join(native, patch));
        addTargets(root, staging);
        if (sameSource(staging, destination)) return;
        fs.rmSync(destination, { recursive: true, force: true });
        try {
            fs.renameSync(staging, destination);
        } catch (error) {
            if (!sameSource(staging, destination)) throw error;
        }
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

if (require.main === module) {
    try {
        prepare();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
module.exports = { prepare };
