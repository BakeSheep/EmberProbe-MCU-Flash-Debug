"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const yauzl = require("yauzl");
const { isOfficialRelease } = require("../src/buildInfo");
const { WASM_FILE } = require("./build-elf-wasm");
const { verify: verifyElfWasm } = require("./verify-elf-wasm");
const { verify: verifyProbeRs } = require("./verify-probe-rs");
const { expectedFiles: expectedDriverFiles } = require("./verify-driver-helper");
const { KOFFI_FILES, KOFFI_BINARIES } = require("./sampling-timer-package");
const { verifyBundle: verifyOpenOcdBundle } = require("./openocd-bundle");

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

function sha256(bytes) {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

function readZipEntryBuffer(zip, entry) {
    return new Promise((resolve, reject) => {
        zip.openReadStream(entry, (error, stream) => {
            if (error) return reject(error);
            const chunks = [];
            stream.on("data", (chunk) => chunks.push(chunk));
            stream.on("error", reject);
            stream.on("end", () => resolve(Buffer.concat(chunks)));
        });
    });
}

async function buildExpectedEntries(
    root,
    {
        release = false,
        hostPlatform = `${process.platform}-${process.arch}`,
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
    for (const archive of openOcdManifest.archives) addFile(`resources/${archive.file}`);
    for (const file of [WASM_FILE, "manifest.json", "THIRD_PARTY_NOTICES.txt"]) {
        addFile(`resources/elf-wasm/${file}`);
    }
    for (const file of XR_DAP_FILES) addFile(`resources/xrdap/${file}`);

    const koffiEntries = [
        ...KOFFI_FILES,
        ...KOFFI_BINARIES.filter((name) => release || name.startsWith(`@koromix/koffi-${hostPlatform}/`))
    ];
    for (const file of koffiEntries) addFile(`dist/sampling-timer/node_modules/${file}`);

    if (release) {
        addFile(openOcdManifest.source.file);
        const driverRoot = path.join(root, "resources/driver-helper/win32-x64");
        const driverExpected = expectedDriverFn(driverRoot);
        addFile("resources/driver-helper/win32-x64/manifest.json");
        for (const [name, digest] of driverExpected) {
            expected.set(`${RUNTIME_PREFIX}resources/driver-helper/win32-x64/${name}`, {
                digest,
                executable: false
            });
        }
        const probeRsRoot = path.join(root, "resources/probe-rs");
        const platforms = verifyProbeRsFn(probeRsRoot, true);
        for (const platform of platforms) {
            const binary = `emberprobe-probe-rs${platform.startsWith("win32-") ? ".exe" : ""}`;
            for (const name of [binary, "manifest.json", "THIRD_PARTY_NOTICES.txt"]) {
                addFile(`resources/probe-rs/${platform}/${name}`, {
                    executable: name === binary && !platform.startsWith("win32-")
                });
            }
        }
    }

    return { version, expected };
}

async function verifyClionPlugin(
    zipPath,
    {
        root = ROOT,
        release = false,
        releaseTag = process.env.RELEASE_TAG || "",
        hostPlatform = `${process.platform}-${process.arch}`,
        verifyElf = verifyElfWasm,
        verifyOpenOcd = verifyOpenOcdBundle,
        verifyProbeRsFn = verifyProbeRs,
        expectedDriverFn = expectedDriverFiles
    } = {}
) {
    const { version, expected } = await buildExpectedEntries(root, {
        release,
        hostPlatform,
        verifyElf,
        verifyOpenOcd,
        verifyProbeRsFn,
        expectedDriverFn
    });
    const expectedJar = `emberprobe-clion/lib/emberprobe-clion-${version}.jar`;
    const packageJsonEntry = `${RUNTIME_PREFIX}package.json`;
    const buildInfoEntry = `${RUNTIME_PREFIX}dist/buildInfo.json`;

    const zip = await new Promise((resolve, reject) =>
        yauzl.open(zipPath, { lazyEntries: true }, (error, opened) => (error ? reject(error) : resolve(opened)))
    );

    const seen = new Set();
    let jarSize = 0;
    let runtimePackage = null;
    let buildInfo = null;

    try {
        await new Promise((resolve, reject) => {
            zip.on("error", reject);
            zip.on("end", resolve);
            zip.on("entry", (entry) => {
                const name = entry.fileName;
                if (seen.has(name)) return reject(new Error(`Duplicate CLion plugin entry: ${name}`));
                seen.add(name);

                if (name === expectedJar) {
                    jarSize = entry.uncompressedSize;
                    return zip.readEntry();
                }

                const spec = expected.get(name);
                const needsContent =
                    name === packageJsonEntry || name === buildInfoEntry || (spec && spec.digest !== null);
                if (!spec && !needsContent) return zip.readEntry();

                if (spec?.executable && !((entry.externalFileAttributes >>> 16) & 0o111)) {
                    return reject(new Error(`CLion plugin native executable mode missing: ${name}`));
                }

                if (!needsContent) {
                    expected.delete(name);
                    return zip.readEntry();
                }

                readZipEntryBuffer(zip, entry)
                    .then((buf) => {
                        if (name === packageJsonEntry) runtimePackage = JSON.parse(buf.toString("utf8"));
                        if (name === buildInfoEntry) buildInfo = JSON.parse(buf.toString("utf8"));
                        if (spec?.digest && sha256(buf) !== spec.digest) {
                            throw new Error(`CLion plugin entry hash mismatch: ${name}`);
                        }
                        expected.delete(name);
                        zip.readEntry();
                    })
                    .catch(reject);
            });
            zip.readEntry();
        });
    } finally {
        zip.close();
    }

    if (jarSize <= 0) throw new Error(`CLion plugin JAR missing or empty: ${expectedJar}`);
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

if (require.main === module) {
    const args = process.argv.slice(2);
    const release = args.includes("--release");
    const positional = args.filter((arg) => !arg.startsWith("--"));
    const targetZip = path.resolve(positional[0] || path.join(ROOT, "dist/emberprobe-clion.zip"));
    verifyClionPlugin(targetZip, { release })
        .then((result) =>
            console.log(
                `Verified CLion plugin ${path.basename(targetZip)} (v${result.version}, officialRelease=${result.officialRelease})`
            )
        )
        .catch((error) => {
            console.error(error.message || error);
            process.exitCode = 1;
        });
}

module.exports = { verifyClionPlugin, CLION_HOST_FILES, DIST_BUNDLES, RUNTIME_PREFIX };
