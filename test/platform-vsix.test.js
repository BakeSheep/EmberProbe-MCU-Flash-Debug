"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const yazl = require("yazl");
const { RELEASE_VSIX_TARGETS, includesPlatformFile, verifyPlatformContents } = require("../scripts/platform-vsix");
const { stagePackage, vsceArgs } = require("../scripts/package-platform-vsix");
const { scenario } = require("./helpers/scenario");

const identity = { name: "emberprobe", publisher: "BakeSheep", version: "1.2.3" };
const sourceUrl =
    "https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug/releases/download/v1.2.3/emberprobe-openocd-source.tar.gz";
const files = [
    ["resources/openocd-darwin-arm64.tar.gz", "darwin-arm64"],
    ["resources/openocd-win32-x64.tar.gz", "win32-x64"],
    ["resources/openocd-linux-x64.tar.gz", "linux-x64"],
    ["resources/probe-rs/linux-x64/emberprobe-probe-rs", "linux-x64"],
    ["resources/probe-rs/darwin-arm64/manifest.json", "darwin-arm64"],
    ["resources/xrdap/linux-x64/libxrdap_ffi.so", "linux-x64"],
    ["resources/xrdap/win32-x64/xrdap_ffi.dll", "win32-x64"],
    ["resources/driver-helper/win32-x64/libwdi.dll", "win32-x64"],
    ["dist/sampling-timer/node_modules/@koromix/koffi-linux-x64/linux_x64/koffi.node", "linux-x64"],
    ["dist/sampling-timer/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node", "win32-x64"]
];

async function writeVsix(file, target, payload, link = sourceUrl) {
    const zip = new yazl.ZipFile();
    const { name, publisher, version } = identity;
    const xml = `<PackageManifest><Metadata><Identity Id="${name}" Publisher="${publisher}" Version="${version}" TargetPlatform="${target}"/></Metadata></PackageManifest>`;
    zip.addBuffer(Buffer.from(xml), "extension.vsixmanifest");
    zip.addBuffer(Buffer.from(`[OpenOCD source](${link})`), "extension/readme.md");
    for (const name of payload) zip.addBuffer(Buffer.from("fixture"), `extension/${name}`);
    zip.end();
    await pipeline(zip.outputStream, fs.createWriteStream(file));
}

async function run() {
    await scenario("each VSIX includes its own native components and shared provenance", () => {
        for (const target of RELEASE_VSIX_TARGETS) {
            for (const [name, expected] of files)
                assert.strictEqual(includesPlatformFile(name, target), target === expected, name);
            assert.ok(includesPlatformFile("resources/openocd-targets-manifest.json", target));
            assert.ok(includesPlatformFile("resources/elf-wasm/emberprobe_elf_wasm.wasm", target));
            assert.ok(includesPlatformFile("resources/xrdap/THIRD_PARTY_LICENSES.txt", target));
            assert.ok(includesPlatformFile("dist/sampling-timer/node_modules/koffi/index.cjs", target));
        }
    });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-platform-test-"));
    try {
        scenario("local staging keeps all listed platforms and excludes unrelated workspace files", () => {
            const manifest = {
                files: ["LICENSE", "resources/openocd-*.tar.gz", "optional-missing-file"],
                scripts: { "vscode:prepublish": "npm run bundle", other: "echo kept" }
            };
            const stage = path.join(directory, "local");
            stagePackage(manifest, stage);
            assert.deepStrictEqual(fs.readdirSync(stage).sort(), ["LICENSE", "package.json", "resources"]);
            assert.deepStrictEqual(fs.readdirSync(path.join(stage, "resources")).sort(), [
                "openocd-darwin-arm64.tar.gz",
                "openocd-linux-x64.tar.gz",
                "openocd-win32-x64.tar.gz"
            ]);
            const staged = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"));
            assert.deepStrictEqual(staged.scripts, { other: "echo kept" });
            assert.strictEqual(manifest.scripts["vscode:prepublish"], "npm run bundle");
            assert(!vsceArgs("local.vsix").includes("--target"));
            const linux = path.join(directory, "linux");
            stagePackage({ ...manifest, ...identity, files: [...manifest.files, "README.md"] }, linux, "linux-x64");
            assert.ok(fs.readFileSync(path.join(linux, "README.md"), "utf8").includes(sourceUrl));
            assert.deepStrictEqual(fs.readdirSync(path.join(linux, "resources")), ["openocd-linux-x64.tar.gz"]);
            assert.deepStrictEqual(vsceArgs("linux.vsix", "linux-x64").slice(-4), [
                "--target",
                "linux-x64",
                "--out",
                "linux.vsix"
            ]);
        });
        const vsix = path.join(directory, "fixture.vsix");
        await scenario("VSIX validation binds package identity to the requested platform", async () => {
            await writeVsix(vsix, "linux-x64", ["resources/openocd-linux-x64.tar.gz"]);
            await verifyPlatformContents(vsix, "linux-x64", identity);
            await assert.rejects(
                verifyPlatformContents(vsix, "linux-x64", { ...identity, version: "2.0.0" }),
                /version mismatch/
            );
            await writeVsix(vsix, "darwin-arm64", []);
            await assert.rejects(verifyPlatformContents(vsix, "linux-x64", identity), /target platform mismatch/);
        });
        await scenario("store overview must link to the exact corresponding source", async () => {
            await writeVsix(vsix, "win32-x64", [], sourceUrl.replace("v1.2.3", "v1.2.2"));
            await assert.rejects(verifyPlatformContents(vsix, "win32-x64", identity), /source link missing/);
        });
        await scenario("a correctly labeled package rejects foreign native files", async () => {
            await writeVsix(vsix, "linux-x64", ["resources/driver-helper/win32-x64/libwdi.dll"]);
            await assert.rejects(verifyPlatformContents(vsix, "linux-x64", identity), /Unexpected linux-x64 file/);
        });
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
