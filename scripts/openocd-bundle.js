"use strict";

const assert = require("assert");
const { createHash } = require("crypto");
const fs = require("fs");
const path = require("path");
const tar = require("tar");
const { archiveInventory, originalPayloadDigest, scriptAdditions } = require("./package-openocd-targets");

const ROOT = path.resolve(__dirname, "..");
const PLATFORMS = ["win32-x64", "linux-x64", "darwin-arm64"];
const DARWIN_FILES = [
    "libexec/libusb-1.0.0.dylib",
    "libexec/libftdi1.dylib",
    "libexec/libhidapi.dylib",
    "distro-info/licenses/libusb-1.0.29/COPYING",
    "distro-info/licenses/libftdi1-1.5/COPYING.LIB",
    "distro-info/licenses/hidapi-hidapi-0.15.0/LICENSE-bsd.txt",
    "distro-info/licenses/jimtcl-0.84/LICENSE",
    "distro-info/licenses/libjaylink-0.5.0/COPYING"
];
const SOURCE_FILE = "native/openocd/emberprobe-openocd-source.tar.gz";
// Applied in this order; 0003 is pending upstream review 9699, and 0008/0009 are
// pinned upstream backports recorded in build-lock.json.
const PATCHES = [
    "0001-emberprobe-read-scatter.patch",
    "0003-stm32c5x-target.patch",
    "0004-emberprobe-c5-local-loaders.patch",
    "0005-gd32f30x-dual-bank.patch",
    "0006-artery-dual-bank.patch",
    "0007-cmsis-dap-tcp.patch",
    "0008-upstream-stm32h5-support.patch",
    "0009-upstream-stability-backports.patch",
    "0010-emberprobe-tcl-noecho.patch"
];
const DISTRIBUTION =
    "EmberProbe OpenOCD 0.12.0-dev (782e24ef5) + scatter v1 + STM32C5/H5 + GD32F30x + AT32 dual-bank + DAPP v1";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function safePath(value) {
    assert.strictEqual(typeof value, "string");
    assert.ok(value && !value.includes("\\") && !value.includes(":"), "Invalid archive path");
    assert.ok(!value.startsWith("/") && !value.split("/").includes(".."), "Archive path escapes its root");
    return value;
}

async function inspectArchive(file) {
    const entries = await archiveInventory(file);
    const names = new Set();
    for (const entry of entries) {
        safePath(entry.path);
        assert.ok(!names.has(entry.path), `Duplicate archive entry: ${entry.path}`);
        names.add(entry.path);
        assert.ok(["File", "SymbolicLink", "Link"].includes(entry.type), `Unsupported entry: ${entry.path}`);
        if (entry.type !== "File") {
            assert.ok(!path.posix.isAbsolute(entry.linkpath), "Absolute archive link");
            safePath(
                path.posix.normalize(
                    entry.type === "Link"
                        ? entry.linkpath
                        : path.posix.join(path.posix.dirname(entry.path), entry.linkpath)
                )
            );
        }
    }
    return entries;
}

async function archiveJson(file, name) {
    let bytes = Buffer.alloc(0);
    let found = false;
    await tar.t({
        file,
        strict: true,
        onentry(entry) {
            if (entry.path.replace(/^\.\//, "") !== name) return;
            assert.ok(!found, `Duplicate metadata: ${name}`);
            found = true;
            entry.on("data", (chunk) => {
                assert.ok(bytes.length + chunk.length <= 8 * 1024 * 1024, "Archive metadata exceeds budget");
                bytes = Buffer.concat([bytes, chunk]);
            });
        }
    });
    assert.ok(found, `Missing metadata: ${name}`);
    return JSON.parse(bytes.toString("utf8"));
}

function buildIdentity(root = ROOT, fromBundle = false) {
    const lock = readJson(path.join(root, "native/openocd/build-lock.json"));
    return {
        lockSha256: sha256(fs.readFileSync(path.join(root, "native/openocd/build-lock.json"))),
        patches: Object.fromEntries(
            PATCHES.map((name) => [name, sha256(fs.readFileSync(path.join(root, "native/openocd", name)))])
        ),
        buildScriptSha256: sha256(fs.readFileSync(path.join(root, "native/openocd/build.sh"))),
        prepareScriptSha256: sha256(fs.readFileSync(path.join(root, "native/openocd/prepare-build.js"))),
        ...(fromBundle
            ? { rebuildScriptSha256: sha256(fs.readFileSync(path.join(root, "native/openocd/rebuild.sh"))) }
            : { image: lock.image }),
        openocdRevision: lock.openocdRevision,
        xpackRevision: lock.xpackRevision,
        submodules: lock.submodules
    };
}

function checkBuild(info, identity, platform, root = ROOT) {
    if (platform === "darwin-arm64") {
        const recipe = fs.readFileSync(path.join(root, "native/openocd/build-darwin.sh"));
        assert.strictEqual(info.recipeSha256, sha256(recipe), "Darwin build recipe mismatch");
    }
    assert.deepStrictEqual(info.identity, identity, "Build does not match the reviewed sources and recipes");
    assert.strictEqual(info.platform, platform, "Build platform mismatch");
    assert.strictEqual(info.buildId, sha256(JSON.stringify(identity)), "Mixed build identity");
}

async function verifySources(file, identity, scriptOverrides) {
    const entries = new Map((await inspectArchive(file)).map((entry) => [entry.path, entry]));
    const source = await archiveJson(file, "source-manifest.json");
    assert.deepStrictEqual(source.identity, identity, "Corresponding sources belong to another build");
    assert.ok(source.files && Object.keys(source.files).length > 0, "Missing source inventory");
    for (const [name, entry] of entries) {
        if (entry.type === "File" && name !== "source-manifest.json")
            assert.strictEqual(source.files[name], entry.sha256, `Unlisted source: ${name}`);
    }
    for (const name of [
        "openocd/src/target/arm_adi_v5.c",
        "openocd/src/jtag/drivers/cmsis_dap_tcp.c",
        "openocd/src/flash/nor/artery.c",
        "openocd/src/flash/nor/stm32f1x.c",
        "openocd/src/flash/nor/stldr.c",
        "openocd/tcl/target/stm32c5x.cfg",
        "openocd/tcl/target/stm32h5x.cfg",
        "openocd/jimtcl/jim.c",
        "openocd/src/jtag/drivers/libjaylink/libjaylink/core.c",
        "openocd/COPYING",
        "recipes/build.sh",
        "recipes/prepare-build.js",
        "recipes/build-lock.json",
        ...PATCHES.map((name) => `recipes/${name}`)
    ])
        assert.ok(entries.has(name), `Corresponding source missing: ${name}`);
    for (const [name, digest] of Object.entries(source.files)) {
        assert.strictEqual(entries.get(safePath(name))?.sha256, digest, `Source digest mismatch: ${name}`);
    }
    const lock = await archiveJson(file, "recipes/build-lock.json");
    for (const [name, dependency] of Object.entries(lock.downloads)) {
        assert.strictEqual(entries.get(`downloads/${name}`)?.sha256, dependency.sha256, `Missing source: ${name}`);
    }
    assert.strictEqual(entries.get("recipes/build-lock.json").sha256, identity.lockSha256);
    assert.strictEqual(entries.get("recipes/build.sh").sha256, identity.buildScriptSha256);
    assert.strictEqual(entries.get("recipes/prepare-build.js").sha256, identity.prepareScriptSha256);
    if (identity.rebuildScriptSha256)
        assert.strictEqual(
            entries.get("recipes/rebuild.sh")?.sha256,
            identity.rebuildScriptSha256,
            "Rebuild recipe mismatch"
        );
    for (const name of PATCHES)
        assert.strictEqual(entries.get(`recipes/${name}`).sha256, identity.patches[name], `Patch mismatch: ${name}`);
    const overrides = source.runtimeScriptOverrides || [];
    if (scriptOverrides) assert.deepStrictEqual(overrides, scriptOverrides, "Runtime script sources mismatch");
    const paths = new Set();
    for (const override of overrides) {
        const name = safePath(override.path);
        assert.ok(/^target\/[^\s]+\.cfg$/.test(name), "Only target Tcl scripts can override a compiled build");
        assert.ok(!paths.has(name), `Duplicate script override: ${name}`);
        paths.add(name);
        assert.strictEqual(
            entries.get(`openocd/tcl/${name}`)?.sha256,
            override.baseSha256,
            `Base script changed: ${name}`
        );
        assert.strictEqual(
            entries.get(`runtime-script-overrides/${name}`)?.sha256,
            override.sha256,
            `Runtime script source changed: ${name}`
        );
    }
    return source;
}

async function verifyBundle(root = ROOT) {
    const manifest = readJson(path.join(root, "resources/openocd-targets-manifest.json"));
    assert.strictEqual(manifest.schemaVersion, 2);
    assert.deepStrictEqual(manifest.archives.map((archive) => archive.platform).sort(), [...PLATFORMS].sort());
    const identity = buildIdentity(root, Boolean(manifest.build.identity.rebuildScriptSha256));
    assert.deepStrictEqual(manifest.build.identity, identity);
    assert.strictEqual(manifest.build.buildId, sha256(JSON.stringify(identity)));
    assert.strictEqual(manifest.source.file, SOURCE_FILE);
    const sourcePath = path.join(root, safePath(manifest.source.file));
    assert.strictEqual(sha256(fs.readFileSync(sourcePath)), manifest.source.sha256, "Source archive changed");
    const source = await verifySources(sourcePath, identity, manifest.scriptOverrides || []);
    assert.strictEqual(
        source.files["recipes/build-darwin.sh"],
        sha256(fs.readFileSync(path.join(root, "native/openocd/build-darwin.sh"))),
        "Darwin source recipe mismatch"
    );
    for (const archive of manifest.archives) {
        const file = path.join(root, "resources", safePath(archive.file));
        assert.strictEqual(sha256(fs.readFileSync(file)), archive.sha256, "Runtime archive changed");
        const inventory = await inspectArchive(file);
        const entries = new Map(inventory.map((entry) => [entry.path, entry]));
        assert.strictEqual(
            originalPayloadDigest(inventory, archive, scriptAdditions(manifest)),
            archive.originalPayloadSha256
        );
        assert.strictEqual(entries.get(archive.binary)?.sha256, archive.binarySha256);
        if (archive.platform !== "win32-x64") assert.ok(entries.get(archive.binary).mode & 0o111);
        if (archive.platform === "darwin-arm64") {
            for (const name of DARWIN_FILES) assert.ok(archive.requiredFiles.includes(name), name);
        }
        for (const required of archive.requiredFiles)
            assert.ok(entries.has(required), `Runtime dependency missing: ${required}`);
        for (const target of manifest.targets) {
            assert.strictEqual(entries.get(`${archive.scriptsRoot}/${target.path}`)?.sha256, target.sha256);
            assert.ok(entries.has(`${archive.scriptsRoot}/${target.canonical}`));
        }
        for (const helper of manifest.targetHelpers || [])
            assert.strictEqual(entries.get(`${archive.scriptsRoot}/${helper.path}`)?.sha256, helper.sha256);
        for (const loader of manifest.flashLoaders || [])
            assert.strictEqual(entries.get(`${archive.scriptsRoot}/${loader.path}`)?.sha256, loader.sha256);
        for (const override of manifest.scriptOverrides || [])
            assert.strictEqual(
                entries.get(`${archive.scriptsRoot}/${override.path}`)?.sha256,
                override.sha256,
                `Runtime script changed: ${override.path}`
            );
        checkBuild(await archiveJson(file, `${archive.prefix}BUILD-INFO.json`), identity, archive.platform, root);
        const provenance = await archiveJson(file, `${archive.prefix}distro-info/emberprobe-targets.json`);
        assert.deepStrictEqual(provenance, {
            upstream: manifest.upstream,
            build: manifest.build,
            source: manifest.source,
            binarySha256: archive.binarySha256,
            originalPayloadSha256: archive.originalPayloadSha256,
            targets: manifest.targets,
            ...(manifest.targetHelpers ? { targetHelpers: manifest.targetHelpers } : {}),
            ...(manifest.flashLoaders ? { flashLoaders: manifest.flashLoaders } : {}),
            ...(manifest.scriptOverrides ? { scriptOverrides: manifest.scriptOverrides } : {})
        });
    }
    return manifest;
}

module.exports = {
    ROOT,
    PLATFORMS,
    DARWIN_FILES,
    SOURCE_FILE,
    PATCHES,
    DISTRIBUTION,
    sha256,
    readJson,
    safePath,
    inspectArchive,
    archiveJson,
    buildIdentity,
    checkBuild,
    verifySources,
    verifyBundle
};
