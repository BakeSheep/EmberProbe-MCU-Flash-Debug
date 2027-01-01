"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const tar = require("tar");
const yazl = require("yazl");
const { pipeline } = require("stream/promises");
const { scenario } = require("./helpers/scenario");
const {
    PLATFORMS,
    DARWIN_FILES,
    SOURCE_FILE,
    PATCHES,
    sha256,
    safePath,
    buildIdentity,
    checkBuild,
    verifyBundle,
    verifySources,
    inspectArchive
} = require("../scripts/openocd-bundle");
const { packageRuntime, packageScriptUpdate, publishFiles } = require("../scripts/package-openocd-runtime");
const { verifyOpenOcdVsix } = require("../scripts/verify-openocd-vsix");

async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-runtime-package-"));
    const root = path.join(tmp, "repo");
    const input = path.join(tmp, "input");
    const put = (name, bytes) => {
        fs.mkdirSync(path.dirname(name), { recursive: true });
        fs.writeFileSync(name, bytes);
    };
    const json = (name, value) => put(name, JSON.stringify(value));
    const sourceDir = path.join(tmp, "sources");
    const source = path.join(input, path.basename(SOURCE_FILE));
    try {
        for (const name of ["build.sh", "build-darwin.sh", "prepare-build.js", "rebuild.sh", ...PATCHES, "README.md"])
            put(path.join(root, "native/openocd", name), `fixture ${name}`);
        json(path.join(root, "native/openocd/build-lock.json"), {
            image: "fixture@sha256:" + "a".repeat(64),
            openocdRevision: "b".repeat(40),
            xpackRevision: "c".repeat(40),
            submodules: { jimtcl: "d".repeat(40) },
            downloads: { "dependency.tar.gz": { sha256: sha256(Buffer.from("dependency source")) } }
        });
        put(path.join(root, "native/vendor/libwdi/COPYING"), "fixture GPLv3 text");
        put(path.join(root, "THIRD_PARTY_NOTICES.md"), "fixture notices");
        const identity = buildIdentity(root);
        const buildId = sha256(JSON.stringify(identity));
        const targetBytes = "source [find target/canonical.cfg]\n";
        const targets = [
            { path: "target/wrapper.cfg", canonical: "target/canonical.cfg", sha256: sha256(Buffer.from(targetBytes)) }
        ];
        put(path.join(root, "resources/openocd-targets/target/wrapper.cfg"), targetBytes);
        const loaderBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]);
        const flashLoaders = [{ path: "flash_loaders/fixture/loader.xldr", sha256: sha256(loaderBytes) }];
        put(path.join(root, "resources/openocd-targets/flash_loaders/fixture/loader.xldr"), loaderBytes);
        json(path.join(root, "resources/openocd-targets-manifest.json"), {
            schemaVersion: 1,
            upstream: { revision: "upstream" },
            targets,
            flashLoaders,
            archives: []
        });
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
            "openocd/COPYING"
        ])
            put(path.join(sourceDir, name), "source " + name);
        const baseScript = "# original target script\n";
        put(path.join(sourceDir, "openocd/tcl/target/fixture.cfg"), baseScript);
        for (const name of ["build.sh", "build-darwin.sh", "prepare-build.js", "build-lock.json", ...PATCHES])
            put(path.join(sourceDir, "recipes", name), fs.readFileSync(path.join(root, "native/openocd", name)));
        put(path.join(sourceDir, "downloads/dependency.tar.gz"), "dependency source");
        const sourceFiles = {};
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const name = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(name);
                else
                    sourceFiles[path.relative(sourceDir, name).split(path.sep).join("/")] = sha256(
                        fs.readFileSync(name)
                    );
            }
        };
        walk(sourceDir);
        json(path.join(sourceDir, "source-manifest.json"), { identity, files: sourceFiles });
        fs.mkdirSync(input, { recursive: true });
        await tar.c({ file: source, cwd: sourceDir, gzip: true }, fs.readdirSync(sourceDir));
        const rawDirs = {};
        const makeRaw = async (platform, overrides = {}) => {
            const dir = path.join(tmp, platform);
            rawDirs[platform] = dir;
            const binary = platform === "win32-x64" ? "bin/openocd.exe" : "bin/openocd";
            for (const name of [
                binary,
                "distro-info/licenses/openocd-0.12.0/COPYING",
                "openocd/scripts/target/canonical.cfg",
                ...(platform === "win32-x64"
                    ? ["bin/libusb-1.0.dll", "bin/libftdi1.dll"]
                    : platform === "darwin-arm64"
                      ? DARWIN_FILES
                      : [
                            "libexec/libusb-1.0.so.0",
                            "libexec/libftdi1.so.2",
                            "libexec/libhidapi-hidraw.so.0",
                            "libexec/libudev.so.1",
                            "distro-info/licenses/libudev-241/LICENSE.LGPL2.1",
                            "distro-info/licenses/libudev-241/SOURCE.txt"
                        ])
            ])
                put(path.join(dir, name), "fixture " + name);
            put(path.join(dir, "openocd/scripts/target/fixture.cfg"), baseScript);
            fs.chmodSync(path.join(dir, binary), 0o755);
            json(path.join(dir, "BUILD-INFO.json"), {
                platform,
                buildId,
                identity,
                ...(platform === "darwin-arm64" ? { recipeSha256: sha256("fixture build-darwin.sh") } : {}),
                ...overrides
            });
            await tar.c(
                {
                    file: path.join(input, `${platform}.tar.gz`),
                    cwd: dir,
                    gzip: true,
                    onWriteEntry: (entry) => {
                        if (entry.stat && entry.path === binary) entry.stat.mode = 0o755;
                    }
                },
                fs.readdirSync(dir)
            );
        };
        await makeRaw("win32-x64");
        await assert.rejects(packageRuntime(input, root), /ENOENT/);
        assert.strictEqual(
            JSON.parse(fs.readFileSync(path.join(root, "resources/openocd-targets-manifest.json"))).schemaVersion,
            1
        );
        await makeRaw("linux-x64", { buildId: "different build" });
        await assert.rejects(packageRuntime(input, root), /Mixed build/);
        await makeRaw("linux-x64");
        await scenario("Require the ARM64 runtime and its reviewed build recipe", async () => {
            await assert.rejects(packageRuntime(input, root), /darwin-arm64.tar.gz/);
            await makeRaw("darwin-arm64", { recipeSha256: "unreviewed" });
            await assert.rejects(packageRuntime(input, root), /Darwin build recipe mismatch/);
            await makeRaw("darwin-arm64");
        });
        const manifest = await packageRuntime(input, root);
        assert.strictEqual(manifest.schemaVersion, 2);
        assert.deepStrictEqual(manifest.flashLoaders, flashLoaders);
        await verifyBundle(root);
        await scenario(
            "Script-only updates preserve native identities and ship auditable source overrides",
            async () => {
                const corrected = "# corrected target event scope\n";
                put(path.join(root, "resources/openocd-targets/target/fixture.cfg"), corrected);
                const updated = await packageScriptUpdate(["target/fixture.cfg"], root);
                assert.strictEqual(
                    updated.build.buildId,
                    manifest.build.buildId,
                    "Tcl edits do not recompile native code"
                );
                assert.notStrictEqual(updated.source.sha256, manifest.source.sha256);
                assert.deepStrictEqual(updated.scriptOverrides, [
                    {
                        path: "target/fixture.cfg",
                        baseSha256: sha256(Buffer.from(baseScript)),
                        sha256: sha256(Buffer.from(corrected))
                    }
                ]);
                const sources = await verifySources(path.join(root, SOURCE_FILE), identity, updated.scriptOverrides);
                assert.deepStrictEqual(sources.runtimeScriptOverrides, updated.scriptOverrides);
                for (const archive of updated.archives) {
                    const previous = manifest.archives.find((item) => item.platform === archive.platform);
                    assert.strictEqual(archive.binarySha256, previous.binarySha256);
                    const entries = await inspectArchive(path.join(root, "resources", archive.file));
                    assert.strictEqual(
                        entries.find((item) => item.path === "openocd/scripts/target/fixture.cfg").sha256,
                        updated.scriptOverrides[0].sha256
                    );
                }
                await verifyBundle(root);
                // Repeating the update is supported; the original native source remains the base, not a previous overlay.
                const repeated = await packageScriptUpdate(["target/fixture.cfg"], root);
                assert.deepStrictEqual(repeated.scriptOverrides, updated.scriptOverrides);
                const unchanged = fs.readFileSync(path.join(root, "resources/openocd-targets-manifest.json"));
                await assert.rejects(packageScriptUpdate(["../escape.cfg"], root), /escapes/);
                await assert.rejects(packageScriptUpdate(["src/target.c"], root), /Only target Tcl/);
                await assert.rejects(packageScriptUpdate(["target/absent.cfg"], root), /no source/);
                await assert.rejects(
                    packageRuntime(input, root, {
                        scriptOverrides: [{ ...updated.scriptOverrides[0], baseSha256: "0".repeat(64) }]
                    }),
                    /Base script changed/
                );
                await assert.rejects(
                    packageRuntime(input, root, {
                        scriptOverrides: [{ ...updated.scriptOverrides[0], sha256: "0".repeat(64) }]
                    }),
                    /Review changed script/
                );
                const rawTarget = path.join(rawDirs["win32-x64"], "openocd/scripts/target/fixture.cfg");
                fs.rmSync(rawTarget);
                await tar.c(
                    { file: path.join(input, "win32-x64.tar.gz"), cwd: rawDirs["win32-x64"], gzip: true },
                    fs.readdirSync(rawDirs["win32-x64"])
                );
                await assert.rejects(packageRuntime(input, root), /Target collision/);
                put(rawTarget, baseScript);
                await tar.c(
                    { file: path.join(input, "win32-x64.tar.gz"), cwd: rawDirs["win32-x64"], gzip: true },
                    fs.readdirSync(rawDirs["win32-x64"])
                );
                assert.deepStrictEqual(
                    fs.readFileSync(path.join(root, "resources/openocd-targets-manifest.json")),
                    unchanged
                );
            }
        );
        // Flash loaders are reviewed additions like target wrappers: shipped in every archive, bytes pinned.
        for (const platform of PLATFORMS) {
            const entries = await inspectArchive(path.join(root, `resources/openocd-${platform}.tar.gz`));
            const loader = entries.find((entry) => entry.path === `openocd/scripts/${flashLoaders[0].path}`);
            assert.strictEqual(loader?.sha256, flashLoaders[0].sha256, platform);
        }
        const loaderFile = path.join(root, "resources/openocd-targets", flashLoaders[0].path);
        fs.writeFileSync(loaderFile, "changed loader");
        await assert.rejects(packageRuntime(input, root), /Review changed target/);
        fs.writeFileSync(loaderFile, loaderBytes);
        const unchanged = fs.readFileSync(path.join(root, "resources/openocd-targets-manifest.json"));
        fs.rmSync(path.join(rawDirs["win32-x64"], "bin/libusb-1.0.dll"));
        await tar.c(
            { file: path.join(input, "win32-x64.tar.gz"), cwd: rawDirs["win32-x64"], gzip: true },
            fs.readdirSync(rawDirs["win32-x64"])
        );
        await assert.rejects(packageRuntime(input, root), /Missing runtime dependency/);
        assert.deepStrictEqual(fs.readFileSync(path.join(root, "resources/openocd-targets-manifest.json")), unchanged);
        for (const bad of ["../escape", "/absolute", "C:/windows", "a\\b", ""]) assert.throws(() => safePath(bad));
        assert.strictEqual(safePath("bin/openocd"), "bin/openocd");
        assert.throws(() => checkBuild({ identity: {}, buildId, platform: "linux-x64" }, identity, "linux-x64"));
        const malicious = path.join(tmp, "malicious.tar.gz");
        await tar.c({ file: malicious, cwd: sourceDir, gzip: true, prefix: "../escape" }, ["source-manifest.json"]);
        await assert.rejects(inspectArchive(malicious), /escapes/);
        await scenario(
            "An offline build binds the recompile recipe even with a matching source inventory",
            async () => {
                const offline = buildIdentity(root, true);
                assert.notDeepStrictEqual(offline, identity);
                const recipe = "recipes/rebuild.sh";
                const fixture = path.join(tmp, "from-bundle.tar.gz");
                for (const content of ["fixture rebuild.sh", "changed rebuild.sh"]) {
                    put(path.join(sourceDir, recipe), content);
                    json(path.join(sourceDir, "source-manifest.json"), {
                        identity: offline,
                        files: { ...sourceFiles, [recipe]: sha256(content) }
                    });
                    await tar.c({ file: fixture, cwd: sourceDir, gzip: true }, fs.readdirSync(sourceDir));
                    if (content.startsWith("changed"))
                        await assert.rejects(verifySources(fixture, offline), /Rebuild recipe mismatch/);
                    else await verifySources(fixture, offline);
                }
                fs.unlinkSync(path.join(sourceDir, recipe));
                json(path.join(sourceDir, "source-manifest.json"), { identity, files: sourceFiles });
            }
        );
        await scenario("Reject missing Darwin libraries before publishing any resources", async () => {
            await makeRaw("win32-x64");
            const cwd = rawDirs["darwin-arm64"];
            fs.unlinkSync(path.join(cwd, "libexec/libhidapi.dylib"));
            await tar.c({ file: path.join(input, "darwin-arm64.tar.gz"), cwd, gzip: true }, fs.readdirSync(cwd));
            await assert.rejects(packageRuntime(input, root), /Missing runtime dependency: libexec\/libhidapi/);
        });
        // Source inventories bind contents as well as the build identity.
        put(path.join(sourceDir, "openocd/COPYING"), "tampered");
        await tar.c({ file: source, cwd: sourceDir, gzip: true }, fs.readdirSync(sourceDir));
        await assert.rejects(verifySources(source, identity), /Unlisted source/);
        // Verify bytes inside the VSIX rather than trusting repository inputs alone.
        const vsix = path.join(tmp, "test.vsix");
        const names = [
            "resources/openocd-targets-manifest.json",
            ...PLATFORMS.map((platform) => `resources/openocd-${platform}.tar.gz`),
            ...[
                "build.sh",
                "build-darwin.sh",
                "prepare-build.js",
                "build-lock.json",
                "rebuild.sh",
                ...PATCHES,
                "README.md"
            ].map((name) => "native/openocd/" + name),
            "native/vendor/libwdi/COPYING",
            "THIRD_PARTY_NOTICES.md"
        ];
        const zip = async (changed = "", omit = "") => {
            const archive = new yazl.ZipFile();
            for (const name of names) {
                if (name !== omit)
                    archive.addBuffer(
                        name === changed ? Buffer.from("changed") : fs.readFileSync(path.join(root, name)),
                        "extension/" + name
                    );
            }
            archive.end();
            await pipeline(archive.outputStream, fs.createWriteStream(vsix));
        };
        await zip();
        await verifyOpenOcdVsix(vsix, root);
        await scenario("Fail verification for a missing or damaged macOS VSIX runtime", async () => {
            const mac = "resources/openocd-darwin-arm64.tar.gz";
            await zip("", mac);
            await assert.rejects(verifyOpenOcdVsix(vsix, root, "darwin-arm64"), /VSIX missing/);
            await zip(mac);
            await assert.rejects(verifyOpenOcdVsix(vsix, root, "darwin-arm64"), /VSIX bytes differ/);
        });
        await zip("resources/openocd-win32-x64.tar.gz");
        await assert.rejects(verifyOpenOcdVsix(vsix, root), /VSIX bytes differ/);
        await zip("", "native/vendor/libwdi/COPYING");
        await assert.rejects(verifyOpenOcdVsix(vsix, root), /VSIX missing/);
        await zip("", "native/openocd/build-lock.json");
        await assert.rejects(verifyOpenOcdVsix(vsix, root), /VSIX missing/);
        const stage = path.join(tmp, "transaction");
        put(path.join(root, "one"), "old");
        put(path.join(stage, "one"), "new");
        put(path.join(stage, "two"), "second");
        assert.throws(
            () =>
                publishFiles(stage, root, ["one", "two"], (from, to) => {
                    if (to === path.join(root, "two")) throw new Error("simulated publication failure");
                    fs.renameSync(from, to);
                }),
            /publication failure/
        );
        assert.strictEqual(fs.readFileSync(path.join(root, "one"), "utf8"), "old");
        assert.ok(!fs.existsSync(path.join(root, "two")));
        console.log("OpenOCD bundle staging, identity, source, dependency, VSIX tampering and rollback tests passed");
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
