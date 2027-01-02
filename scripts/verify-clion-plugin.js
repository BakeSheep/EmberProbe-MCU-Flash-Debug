"use strict";

const assert = require("node:assert/strict");
const { buffer } = require("node:stream/consumers");
const { XMLParser } = require("fast-xml-parser");
const { CLION_VARIANTS, openOcdSourceUrl } = require("./release-assets");
const { includesPlatformFile } = require("./platform-vsix");
const fs = require("node:fs");
const path = require("node:path");
const yauzl = require("yauzl");
const { isOfficialRelease } = require("../src/buildInfo");
const { WASM_FILE } = require("./build-elf-wasm");
const { verify: verifyElfWasm } = require("./verify-elf-wasm");
const { verify: verifyProbeRs } = require("./verify-probe-rs");
const { expectedFiles: expectedDriverFiles } = require("./verify-driver-helper");
const { KOFFI_FILES, KOFFI_BINARIES } = require("./sampling-timer-package");
const { PATCHES, sha256, verifyBundle: verifyOpenOcdBundle } = require("./openocd-bundle");

const ROOT = path.resolve(__dirname, "..");
const RUNTIME_PREFIX = "emberprobe-clion/emberprobe-runtime/";
const CLION_HOST_FILES = [
    "cmake-build.js",
    "debug-bridge.js",
    "entry.js",
    "http-bridge.js",
    "prelude.js",
    "registry-dirs.js",
    "rpc.js",
    "state-store.js",
    "theme-defaults.js",
    "vscode-shim.js"
];
const DIST_BUNDLES = [
    "extension.js",
    "debugAdapter.js",
    "mcp-server.js",
    "samplingWorker.js",
    "chartHistoryWorker.js",
    "fftComputeWorker.js",
    "svdWorker.js",
    "elfWorker.js",
    "rttPanelXterm.js",
    "rttPanelXterm.css",
    "buildInfo.json"
];
const XR_DAP_FILES = [
    "manifest.json",
    "LICENSE",
    "THIRD_PARTY_LICENSES.txt",
    "win32-x64/xrdap_ffi.dll",
    "linux-x64/libxrdap_ffi.so"
];

async function verifyDescriptor(bytes, version, variant) {
    const jar = await yauzl.fromBufferPromise(bytes);
    let plugin;
    try {
        for await (const entry of jar.eachEntry()) {
            if (entry.fileName !== "META-INF/plugin.xml") continue;
            assert.ok(!plugin && entry.uncompressedSize < 1024 * 1024, "Duplicate or oversized plugin.xml");
            const xml = await buffer(await jar.openReadStreamPromise(entry));
            const parser = new XMLParser({ processEntities: false, ignoreAttributes: false });
            plugin = parser.parse(xml.toString("utf8"))["idea-plugin"];
        }
    } finally {
        jar.close();
    }
    assert.equal(plugin?.id, "com.bakesheep.emberprobe", "CLion plugin ID mismatch");
    assert.equal(plugin.version, `${version}-${variant.suffix}`, "CLion variant version mismatch");
    assert.equal(plugin["idea-version"]?.["@_since-build"], "261", "CLion minimum build mismatch");
    assert.equal(plugin["idea-version"]["@_until-build"], undefined, "Unexpected CLion upper build limit");
    // nativeVariants appends <depends> when the descriptor already uses that form.
    const modules = [plugin.depends].flat().filter((id) => /^com\.intellij\.modules\.(os|arch)\./.test(id));
    assert.deepEqual(
        modules.sort(),
        [`com.intellij.modules.arch.${variant.arch}`, `com.intellij.modules.os.${variant.os}`],
        "CLion platform dependencies mismatch"
    );
    assert.ok(plugin["change-notes"]?.includes(openOcdSourceUrl(version)), "Missing OpenOCD source link");
}

async function buildExpectedEntries(
    root,
    {
        release = false,
        target = "",
        verifyElf = verifyElfWasm,
        verifyOpenOcd = verifyOpenOcdBundle,
        verifyProbeRsFn = verifyProbeRs,
        expectedDriverFn = expectedDriverFiles
    } = {}
) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const version = String(manifest.version || "");
    if (!version) throw new Error("package.json is missing version");

    const elfWasmRoot = path.join(root, "resources/elf-wasm");
    verifyElf(elfWasmRoot, { checkSources: release, repoRoot: root });
    const openOcdManifest = await verifyOpenOcd(root);

    const expected = new Map();
    const addFile = (relativePath, { executable = false, checkBytes = true } = {}) => {
        const localPath = path.join(root, relativePath);
        if (!fs.existsSync(localPath)) {
            throw new Error(`Missing source file for CLion plugin verification: ${relativePath}`);
        }
        expected.set(`${RUNTIME_PREFIX}${relativePath}`, {
            digest: checkBytes ? sha256(fs.readFileSync(localPath)) : null,
            executable
        });
    };

    for (const file of CLION_HOST_FILES) addFile(`clion/host/${file}`, { checkBytes: false });
    for (const file of DIST_BUNDLES) addFile(`dist/${file}`, { checkBytes: false });
    addFile("package.json", { checkBytes: false });
    addFile("LICENSE", { checkBytes: false });
    addFile("THIRD_PARTY_NOTICES.md");
    addFile("src/samplingClock.js");
    addFile("resources/deployment.schema.json");
    addFile("resources/openocd-targets-manifest.json");
    for (const archive of openOcdManifest.archives) {
        if (archive.platform === target) addFile(`resources/${archive.file}`);
    }
    for (const file of [
        ...PATCHES,
        "README.md",
        "build-lock.json",
        "build.sh",
        "build-darwin.sh",
        "prepare-build.js",
        "rebuild.sh"
    ]) {
        addFile(`native/openocd/${file}`);
    }
    addFile("native/vendor/libwdi/COPYING");
    if (target === "win32-x64") addFile("native/vendor/libwdi/COPYING-LGPL");
    for (const file of [WASM_FILE, "manifest.json", "THIRD_PARTY_NOTICES.txt"]) {
        addFile(`resources/elf-wasm/${file}`);
    }
    for (const file of XR_DAP_FILES) {
        if (includesPlatformFile(`resources/xrdap/${file}`, target)) addFile(`resources/xrdap/${file}`);
    }
    for (const name of [...KOFFI_FILES, ...KOFFI_BINARIES]) {
        const file = `dist/sampling-timer/node_modules/${name}`;
        if (includesPlatformFile(file, target)) addFile(file);
    }

    if (release && target === "win32-x64") {
        const driverRoot = path.join(root, "resources/driver-helper/win32-x64");
        const driverExpected = expectedDriverFn(driverRoot);
        addFile("resources/driver-helper/win32-x64/manifest.json");
        for (const [name, digest] of driverExpected) {
            expected.set(`${RUNTIME_PREFIX}resources/driver-helper/win32-x64/${name}`, {
                digest,
                executable: false
            });
        }
    }
    const platforms = verifyProbeRsFn(path.join(root, "resources/probe-rs"), true);
    assert.ok(platforms.includes(target), `Missing native sampler: ${target}`);
    const binary = `emberprobe-probe-rs${target === "win32-x64" ? ".exe" : ""}`;
    for (const name of [binary, "manifest.json", "THIRD_PARTY_NOTICES.txt"]) {
        addFile(`resources/probe-rs/${target}/${name}`, {
            executable: name === binary && target !== "win32-x64"
        });
    }

    return { version, expected };
}

async function verifyClionPlugin(
    zipPath,
    {
        root = ROOT,
        release = false,
        releaseTag = process.env.RELEASE_TAG || "",
        target = "",
        verifyElf = verifyElfWasm,
        verifyOpenOcd = verifyOpenOcdBundle,
        verifyProbeRsFn = verifyProbeRs,
        expectedDriverFn = expectedDriverFiles
    } = {}
) {
    const variant = CLION_VARIANTS.find((item) => item.target === target);
    assert.ok(variant, `Unknown CLion target: ${target}`);
    const { version, expected } = await buildExpectedEntries(root, {
        release,
        target,
        verifyElf,
        verifyOpenOcd,
        verifyProbeRsFn,
        expectedDriverFn
    });
    const expectedJar = `emberprobe-clion/lib/emberprobe-clion-${version}.jar`;
    const packageJsonEntry = `${RUNTIME_PREFIX}package.json`;
    const buildInfoEntry = `${RUNTIME_PREFIX}dist/buildInfo.json`;

    const zip = await yauzl.openPromise(zipPath);
    const seen = new Set();
    let runtimePackage;
    let buildInfo;
    try {
        for await (const entry of zip.eachEntry()) {
            const name = entry.fileName;
            if (seen.has(name)) throw new Error(`Duplicate CLion plugin entry: ${name}`);
            seen.add(name);
            if (name.endsWith("/")) continue;
            if (path.posix.basename(name) === "emberprobe-openocd-source.tar.gz") {
                throw new Error("OpenOCD corresponding source must be a separate Release asset");
            }
            if (name === expectedJar) {
                await verifyDescriptor(await buffer(await zip.openReadStreamPromise(entry)), version, variant);
                continue;
            }
            if (name.startsWith(RUNTIME_PREFIX) && !includesPlatformFile(name.slice(RUNTIME_PREFIX.length), target)) {
                throw new Error(`Unexpected ${target} file: ${name}`);
            }
            const spec = expected.get(name);
            if (!spec) continue;
            if (spec.executable && !((entry.externalFileAttributes >>> 16) & 0o111)) {
                throw new Error(`CLion plugin native executable mode missing: ${name}`);
            }
            if (spec.digest || name === packageJsonEntry || name === buildInfoEntry) {
                const bytes = await buffer(await zip.openReadStreamPromise(entry));
                if (name === packageJsonEntry) runtimePackage = JSON.parse(bytes.toString("utf8"));
                if (name === buildInfoEntry) buildInfo = JSON.parse(bytes.toString("utf8"));
                if (spec.digest && sha256(bytes) !== spec.digest)
                    throw new Error(`CLion plugin entry hash mismatch: ${name}`);
            }
            expected.delete(name);
        }
    } finally {
        zip.close();
    }

    if (!seen.has(expectedJar)) throw new Error(`CLion plugin JAR missing or empty: ${expectedJar}`);
    if (expected.size > 0) {
        throw new Error(`CLion plugin missing required files: ${[...expected.keys()].slice(0, 10).join(", ")}`);
    }
    if (!runtimePackage || runtimePackage.version !== version) {
        throw new Error(`CLion runtime package.json version mismatch: ${runtimePackage?.version}`);
    }
    if (!buildInfo || buildInfo.version !== version) {
        throw new Error(`CLion runtime buildInfo.json version mismatch: ${buildInfo?.version}`);
    }
    if (release && releaseTag) {
        const expectedOfficial = isOfficialRelease(version, releaseTag);
        if (buildInfo.officialRelease !== expectedOfficial) {
            throw new Error(
                `CLion runtime officialRelease mismatch for ${releaseTag}: expected ${expectedOfficial}, got ${buildInfo.officialRelease}`
            );
        }
    }

    return { version, jar: expectedJar, officialRelease: Boolean(buildInfo.officialRelease) };
}

async function stageVariants(release) {
    const { version } = require("../package.json");
    const manifest = await verifyOpenOcdBundle(ROOT);
    for (const { target, suffix, asset } of CLION_VARIANTS) {
        const zip = path.join(ROOT, `clion/plugin/build/distributions/emberprobe-clion-${version}-${suffix}.zip`);
        await verifyClionPlugin(zip, { target, release, verifyOpenOcd: async () => manifest });
        fs.copyFileSync(zip, path.join(ROOT, asset));
        console.log(`Verified ${asset} (${fs.statSync(zip).size} bytes)`);
    }
}

if (require.main === module) {
    stageVariants(process.argv.includes("--release")).catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = { verifyClionPlugin, CLION_HOST_FILES, DIST_BUNDLES, RUNTIME_PREFIX };
