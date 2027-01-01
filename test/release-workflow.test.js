"use strict";
const assert = require("assert");
const { assertColumn, assertFields, rejectsCode, throwsCode } = require("./helpers/assertions");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pipeline } = require("node:stream/promises");
const yazl = require("yazl");
const yaml = require("yaml");
const { publishRelease } = require("../scripts/publish-release");
const { CLION_VARIANTS, openOcdSourceUrl } = require("../scripts/release-assets");
const { PATCHES } = require("../scripts/openocd-bundle");
const { source } = require("../resources/openocd-targets-manifest.json");
const clionPaths = CLION_VARIANTS.map(({ asset }) => asset);
const { RELEASE_VSIX_PATHS, RELEASE_VSIX_TARGETS } = require("../scripts/platform-vsix");
const { vsceArgs } = require("../scripts/package-platform-vsix");
const { verifyClionPlugin, CLION_HOST_FILES, DIST_BUNDLES, RUNTIME_PREFIX } = require("../scripts/verify-clion-plugin");
const {
    buildJetBrainsCommand,
    buildChildEnv: buildJetBrainsChildEnv,
    publishJetBrains
} = require("../scripts/publish-jetbrains");
const { WASM_FILE } = require("../scripts/build-elf-wasm");
const { KOFFI_FILES, KOFFI_BINARIES } = require("../scripts/sampling-timer-package");
const { scenario } = require("./helpers/scenario");
const {
    DEFAULT_VSIX_PATH,
    VSCE_PACKAGE,
    OVSX_PACKAGE,
    buildStoreCommand,
    buildChildEnv,
    publishStore
} = require("../scripts/publish-store");
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "../package.json"), "utf8"));
const read = (name) => yaml.parse(fs.readFileSync(path.join(__dirname, "../.github/workflows", name + ".yml"), "utf8"));
const ci = read("ci"),
    release = read("release"),
    hil = read("hil");
assert.deepStrictEqual(ci.on.push.branches, ["master"]);
assert.ok(Object.hasOwn(ci.on, "pull_request") && Object.hasOwn(ci.on, "workflow_call"));
assert.deepStrictEqual(ci.jobs.check.strategy.matrix.os, ["windows-latest", "ubuntu-latest", "macos-latest"]);
assert.strictEqual(ci.jobs.check.name, "Node ${{ matrix.os }}");
assert.strictEqual(ci.jobs.check.steps.filter((s) => s.run === "npm run check").length, 1);
assert.ok(!ci.jobs.check.steps.some((s) => s.run === "npm run quality"));
assert.ok(ci.jobs.quality.steps.some((s) => s.run === "npm run quality"));
assert.deepStrictEqual(ci.jobs["native-probe-rs"].strategy.matrix.os, [
    "windows-latest",
    "ubuntu-latest",
    "macos-latest"
]);
assert.ok(
    ci.jobs["native-probe-rs"].steps.some(
        (s) => s.run === "cargo test --locked --manifest-path native/probe-rs/Cargo.toml"
    )
);
scenario("Rebuild cached native helpers when shared parser inputs change", () => {
    const cache = ci.jobs["native-probe-rs"].steps.find((step) => step.id === "prebuilt-probe-rs");
    const inputs = cache.with.key
        .match(/hashFiles\(([^)]+)\)/)[1]
        .split(",")
        .map((value) => value.trim());
    for (const file of ["native/elf-core/Cargo.toml", "native/elf-core/src/**", "native/probe-rs/Cargo.lock"])
        assert(inputs.includes("'" + file + "'"), file);
});

scenario("CLion and installed VSIX checks consume verified native artifacts independently", () => {
    const native = ci.jobs["native-probe-rs"];
    const installed = ci.jobs["installed-vsix"];
    const clion = ci.jobs.clion;
    assert.strictEqual(installed.needs, "native-probe-rs");
    assert.strictEqual(clion.needs, "native-probe-rs");
    assert.deepStrictEqual(installed.strategy.matrix.os, native.strategy.matrix.os);
    assert(!native.steps.some((step) => step.run?.includes("runPackaged") || step.run === "npm run package"));
    const artifact = "native-probe-rs-${{ matrix.os }}";
    assert(native.steps.some((step) => step.with?.name === artifact && step.with.path === "resources/probe-rs/"));
    const steps = installed.steps;
    const download = steps.findIndex((step) => step.with?.name === artifact && step.with.path === "resources/probe-rs");
    const verify = steps.findIndex((step) => step.run === "node scripts/verify-probe-rs.js");
    const mode = steps.findIndex((step) => step.run?.includes("chmod 755") && step.if === "runner.os != 'Windows'");
    const pack = steps.findIndex((step) => step.run === "npm run package");
    assert(download >= 0 && download < verify && verify < mode && mode < pack);
    const smoke = steps.slice(pack + 1).filter((step) => step.run?.includes("test/e2e/runPackaged.js"));
    assertColumn(smoke, "if", ["runner.os == 'Linux'", "runner.os != 'Linux'"]);
    assert(
        clion.steps.some((step) => step.run?.includes("test buildPluginVariants verifyPluginStructure verifyPlugin "))
    );
    assert(clion.steps.some((step) => step.run === "node scripts/verify-clion-plugin.js"));
    assert(
        clion.steps.some(
            (step) => step.run?.includes("runtime-smoke.js") && step.run.includes(RELEASE_VSIX_TARGETS.join(" "))
        )
    );
    assert.strictEqual(pkg.scripts.package, "node scripts/package-platform-vsix.js --local");
    assert.strictEqual(pkg.scripts["package:platforms"], "node scripts/package-platform-vsix.js");
});

scenario("Run both unpacked macOS OpenOCD packages on Apple Silicon in release gates", () => {
    const job = ci.jobs["macos-openocd"];
    assert.equal(job.needs, "clion");
    assert.equal(job["runs-on"], "macos-latest");
    const upload = ci.jobs.clion.steps.find((step) => step.with?.name === "macos-openocd-packages");
    assert.ok(job.steps.some((step) => step.with?.name === upload.with.name));
    const smoke = job.steps.find((step) => step.run?.includes("check-darwin-openocd.js"));
    for (const file of ["emberprobe-darwin-arm64.vsix", "emberprobe-clion-darwin-arm64.zip"]) {
        assert.ok(upload.with.path.includes(file));
        assert.ok(smoke.run.includes("unzip -q dist/" + file));
    }
    assert.ok(smoke.run.includes("env -i PATH=/usr/bin:/bin"));
});

scenario("Publish only the ELF parser rebuilt, verified and tested by the release gates", () => {
    const steps = ci.jobs["elf-wasm"].steps;
    const build = steps.findIndex((step) => step.run === "npm run build:elf-wasm");
    const verify = steps.findIndex(
        (step, i) => i > build && step.run === "node scripts/verify-elf-wasm.js --check-sources"
    );
    const tests = steps.findIndex((step) => step.run?.includes("node test/elf-worker.test.js"));
    const upload = steps.findIndex((step) => step.with?.name === "tested-elf-wasm");
    assert(build >= 0 && build < verify && verify < tests && tests < upload);
    assert.strictEqual(steps[upload].uses, "actions/upload-artifact@v7");
    assert.strictEqual(steps[upload].with.path, "resources/elf-wasm/");
    assert.strictEqual(steps[upload].with["if-no-files-found"], "error");
    const releaseSteps = release.jobs.build.steps;
    const download = releaseSteps.findIndex((step) => step.with?.name === "tested-elf-wasm");
    const check = releaseSteps.findIndex((step) => step.run === "node scripts/verify-elf-wasm.js --check-sources");
    const pack = releaseSteps.findIndex((step) => step.run === "npm run package:platforms");
    assert(download >= 0 && download < check && check < pack);
    assert.strictEqual(releaseSteps[download].uses, "actions/download-artifact@v8");
    assert.strictEqual(releaseSteps[download].with.path, "resources/elf-wasm");
    assert(!releaseSteps.some((step) => step.run?.includes("build:elf-wasm")));
});

const linuxNative = ci.jobs["native-probe-rs"].steps.find((step) => step.if === "runner.os == 'Linux'");
assert.match(linuxNative.run, /docker run[\s\S]*almalinux:8[\s\S]*node scripts\/build-probe-rs\.js/);
assert.match(linuxNative.run, /node scripts\/verify-probe-rs\.js --linux-abi/);
assert.ok(release.jobs.build.steps.some((s) => s.run === "node scripts/verify-probe-rs.js --release --linux-abi"));
assert.ok(release.jobs.build.steps.some((s) => s.run === "npm run package:platforms"));
const releasePackages = release.jobs.build.steps.find((s) => s.with?.name === "emberprobe-platform-vsix");
assert.strictEqual(releasePackages.uses, "actions/upload-artifact@v7");
assert.deepStrictEqual(releasePackages.with.path.trim().split("\n"), RELEASE_VSIX_PATHS);
assert.ok(release.jobs.build.steps.some((step) => step.run?.includes("unzip -q dist/emberprobe-linux-x64.vsix")));
assert.ok(ci.jobs["driver-helper"].steps.some((s) => s.run === "./scripts/build-driver-helper.ps1"));
for (const job of Object.values(ci.jobs)) {
    assert.ok(job["timeout-minutes"] <= 20);
    assert.ok(job.steps.some((s) => s.if === "failure()" && s.with?.["retention-days"] === 14));
}
assert.deepStrictEqual(release.on.push.tags, ["v*.*.*"], "tag trigger must cover stable and prerelease tags");
assert.strictEqual(release.jobs.gates.uses, "./.github/workflows/ci.yml");
assert.deepStrictEqual(release.jobs.build.needs, ["gates", "driver-helper"]);
assert.ok(release.jobs["driver-helper"].steps.some((s) => s.run === "node scripts/verify-driver-helper.js"));
assert.ok(!release.jobs["driver-helper"].steps.some((s) => /sign-driver-helper\.ps1/.test(s.run || "")));
assert.ok(release.jobs.build.steps.some((s) => s.run === "node scripts/verify-driver-helper.js"));
assert.ok(ci.jobs.check.steps.some((s) => s.run === "npm run check:openocd-bundle"));
assert.ok(
    release.jobs.build.steps.some(
        (s) => s.with?.name === "emberprobe-openocd-source" && s.uses === "actions/upload-artifact@v7"
    )
);
assert.ok(
    release.jobs.publish.steps.some(
        (s) => s.with?.name === "emberprobe-openocd-source" && s.uses === "actions/download-artifact@v8"
    )
);
assert.deepStrictEqual(release.jobs.publish.needs, ["build", "build-clion"]);
assert.ok(release.jobs.publish.steps.some((step) => step.with?.name === "emberprobe-platform-vsix"));
assert.ok(
    release.jobs.publish.steps.some(
        (step) =>
            step.uses === "actions/download-artifact@v8" &&
            step.with?.name === "emberprobe-clion-plugin" &&
            step.with?.path === "dist"
    )
);
assert.strictEqual(release.permissions.contents, "read");
assert.strictEqual(release.jobs.publish.permissions.contents, "write");
assert.ok(!release.jobs.publish.permissions["id-token"]);
assertFields(release.on.workflow_dispatch.inputs.rebuild, { type: "boolean", default: false });
const releaseSource = "${{ inputs.rebuild && github.sha || inputs.tag || github.ref }}";
assert.strictEqual(release.jobs.gates.with.ref, releaseSource);
for (const name of [
    "build",
    "build-clion",
    "driver-helper",
    "publish",
    "publish-marketplace",
    "publish-openvsx",
    "publish-jetbrains"
]) {
    assert.strictEqual(
        release.jobs[name].steps.find((step) => step.uses === "actions/checkout@v7").with.ref,
        releaseSource
    );
}
scenario("Release builds, verifies and publishes the CLion plugin archive", () => {
    const job = release.jobs["build-clion"];
    assert.ok(job, "missing build-clion job");
    assert.ok(job["timeout-minutes"] <= 20);
    assert.deepStrictEqual(job.needs, ["gates", "driver-helper"]);
    assert.strictEqual(job.env.RELEASE_TAG, "${{ inputs.tag || github.ref_name }}");
    const steps = job.steps;
    const koffi = steps.findIndex((step) => step.run?.includes("@koromix/koffi-win32-x64"));
    const elf = steps.findIndex((step) => step.with?.name === "tested-elf-wasm");
    const driver = steps.findIndex((step) => step.with?.name === "native-driver-helper");
    const probeRs = steps.findIndex((step) => step.with?.pattern === "native-probe-rs-*");
    const bundle = steps.findIndex((step) => step.run === "npm run bundle");
    const gradle = steps.findIndex((step) =>
        step.run?.includes("buildPluginVariants verifyPluginStructure verifyPlugin")
    );
    const verify = steps.findIndex((step) => step.run?.includes("node scripts/verify-clion-plugin.js --release"));
    const smoke = steps.findIndex((step) => step.run?.includes("runtime-smoke.js"));
    const upload = steps.findIndex(
        (step) =>
            step.uses === "actions/upload-artifact@v7" &&
            step.with?.name === "emberprobe-clion-plugin" &&
            step.with?.path.trim() === clionPaths.join("\n") &&
            step.with?.["if-no-files-found"] === "error"
    );
    assert(koffi >= 0 && elf >= 0 && driver >= 0 && probeRs >= 0);
    assert(koffi < bundle && elf < bundle && driver < bundle && probeRs < bundle);
    assert(bundle < gradle && gradle < verify && verify < smoke && smoke < upload);
    assert.deepStrictEqual(
        CLION_VARIANTS.map(({ target }) => target),
        RELEASE_VSIX_TARGETS
    );
    assert(steps[smoke].run.includes(RELEASE_VSIX_TARGETS.join(" ")));
    const publish = release.jobs.publish.steps;
    const makePublic = publish.findIndex((step) => step.run === "node scripts/publish-release.js");
    assert(
        makePublic >= 0 &&
            publish
                .slice(makePublic + 1)
                .some((step) => step.run?.includes("openOcdSourceUrl") && step.run.includes("sha256sum --check"))
    );
});
assert.strictEqual(release.jobs.publish.env.REPLACE_RELEASE_ASSET, "${{ inputs.rebuild && 'true' || 'false' }}");
for (const [jobName, target] of [
    ["publish-marketplace", "marketplace"],
    ["publish-openvsx", "openvsx"]
]) {
    const job = release.jobs[jobName];
    assert.ok(job, `missing ${jobName} job`);
    assert.ok(job["timeout-minutes"] <= 15);
    assert.deepStrictEqual(job.needs, ["build", "publish"]);
    assert.strictEqual(job.if, "${{ !inputs.rebuild && !contains(inputs.tag || github.ref_name, '-') }}");
    assert.strictEqual(job.environment, "release");
    assert.deepStrictEqual(job.permissions, { contents: "read", "id-token": "write" });
    assert.strictEqual(job.env.RELEASE_TAG, "${{ inputs.tag || github.ref_name }}");
    assert.strictEqual(job.env.REBUILD_RELEASE, "${{ inputs.rebuild && 'true' || 'false' }}");
    assert.ok(
        job.steps.some(
            (step) =>
                step.uses === "actions/download-artifact@v8" &&
                step.with?.name === "emberprobe-platform-vsix" &&
                step.with?.path === "dist"
        )
    );
    assert.ok(job.steps.some((step) => step.run === `node scripts/publish-store.js ${target}`));
}
scenario("Release publishes verified CLion plugin to JetBrains Marketplace on stable tags only", () => {
    const job = release.jobs["publish-jetbrains"];
    assert.ok(job, "missing publish-jetbrains job");
    assert.ok(job["timeout-minutes"] <= 15);
    assert.deepStrictEqual(job.needs, ["build-clion", "publish"]);
    assert.strictEqual(job.if, "${{ !inputs.rebuild && !contains(inputs.tag || github.ref_name, '-') }}");
    assert.strictEqual(job.environment, "release");
    assert.deepStrictEqual(job.permissions, { contents: "read" });
    assert.strictEqual(job.env.RELEASE_TAG, "${{ inputs.tag || github.ref_name }}");
    assert.strictEqual(job.env.REBUILD_RELEASE, "${{ inputs.rebuild && 'true' || 'false' }}");
    assert.strictEqual(job.env.JETBRAINS_MARKETPLACE_TOKEN, "${{ secrets.JETBRAINS_MARKETPLACE_TOKEN }}");
    assert.ok(
        job.steps.some(
            (step) =>
                step.uses === "actions/download-artifact@v8" &&
                step.with?.name === "emberprobe-clion-plugin" &&
                step.with?.path === "dist"
        )
    );
    assert.ok(job.steps.some((step) => step.run === "node scripts/publish-jetbrains.js"));
});
assert.ok(
    vsceArgs(DEFAULT_VSIX_PATH).includes(`--package=${VSCE_PACKAGE}`),
    `package script and publish-store.js must pin the same vsce version (${VSCE_PACKAGE})`
);
const buildScript = fs.readFileSync(path.join(__dirname, "../scripts/build-driver-helper.ps1"), "utf8");
assert.match(buildScript, /manifest\.json/);
assert.match(buildScript, /Get-FileHash -LiteralPath \$file -Algorithm SHA256/);
assert.strictEqual(release.concurrency["cancel-in-progress"], false);
assert.strictEqual(hil.jobs["flash-verify"].if, "vars.HIL_ENABLED == 'true'");
assert.ok(!Object.hasOwn(hil.on, "pull_request") && !Object.hasOwn(hil.on, "push"));
assert.strictEqual(hil.jobs["flash-verify"].strategy["max-parallel"], 1);
for (const state of ["missing", "draft", "public"]) {
    const calls = [];
    const result = publishRelease("v1.2.3", (args) => {
        calls.push(args);
        if (args[1] === "view") {
            if (state === "missing") throw new Error("release not found");
            return JSON.stringify({ isDraft: state === "draft" });
        }
        return "";
    });
    assert.strictEqual(result.published, state !== "public");
    if (state === "public") assert.strictEqual(calls.length, 1);
    else {
        assert.deepStrictEqual(
            calls.slice(-2).map((args) => args[1]),
            ["upload", "edit"]
        );
        assert.ok(calls[calls.length - 1].includes("--draft=false"));
        assert.deepStrictEqual(calls.find((args) => args[1] === "upload").slice(3, -1), [
            ...RELEASE_VSIX_PATHS,
            ...clionPaths,
            "native/openocd/emberprobe-openocd-source.tar.gz"
        ]);
    }
}
const publicRelease = JSON.stringify({
    isDraft: false,
    assets: [{ name: path.basename(source.file), digest: `sha256:${source.sha256}` }]
});
scenario("Keep public OpenOCD sources pinned across package rebuilds", () => {
    for (const assets of [[], [{ name: path.basename(source.file), digest: "sha256:changed" }]]) {
        assert.throws(
            () =>
                publishRelease(
                    "v1.2.3",
                    (args) => {
                        assert(args[1] === "view" || args[0] === "api");
                        return JSON.stringify({ isDraft: false, assets });
                    },
                    { replaceAsset: true }
                ),
            /Missing or changed public OpenOCD source/
        );
    }
});
for (const replaceAsset of [true, false, "true"]) {
    const calls = [];
    const result = publishRelease(
        "v1.2.3",
        (args) => {
            calls.push(args);
            return args[1] === "view" || args[0] === "api" ? publicRelease : "";
        },
        { replaceAsset }
    );
    assert.strictEqual(result.published, replaceAsset === true);
    assert.strictEqual(calls.length, replaceAsset === true ? 3 : 1);
    if (replaceAsset === true) {
        assert.deepStrictEqual(calls[1], ["api", "repos/{owner}/{repo}/releases/tags/v1.2.3"]);
        assert.deepStrictEqual(calls[2], [
            "release",
            "upload",
            "v1.2.3",
            ...RELEASE_VSIX_PATHS,
            ...clionPaths,
            "--clobber"
        ]);
    }
}
assert.throws(
    () =>
        publishRelease(
            "v1.2.3",
            (args) => {
                if (args[1] === "view" || args[0] === "api") return publicRelease;
                throw new Error("replacement upload failed");
            },
            { replaceAsset: true }
        ),
    /replacement upload failed/
);
const failed = [];
assert.throws(
    () =>
        publishRelease("v1.2.3", (args) => {
            failed.push(args);
            if (args[1] === "view") return '{"isDraft":true}';
            if (args[1] === "upload") throw new Error("upload failed");
            return "";
        }),
    /upload failed/
);
assert.ok(!failed.some((args) => args.includes("--draft=false")));
assert.throws(
    () =>
        publishRelease("v1.2.3", () => {
            throw new Error("HTTP 403");
        }),
    /403/
);
for (const [tag, prerelease] of [
    ["v1.2.3", false],
    ["v1.2.3-rc.1", true]
]) {
    for (const state of ["missing", "draft"]) {
        const calls = [];
        publishRelease(tag, (args) => {
            calls.push(args);
            if (args[1] === "view") {
                if (state === "missing") throw new Error("release not found");
                return '{"isDraft":true}';
            }
            return "";
        });
        const prepare = calls.find((args) => args[1] === (state === "missing" ? "create" : "edit"));
        assert.strictEqual(prepare.includes("--prerelease"), prerelease, `${tag} ${state}`);
    }
}
throwsCode(() => publishRelease("main"), "INVALID_RELEASE_TAG");
throwsCode(() => publishRelease("v1.2.3-nightly.1"), "INVALID_RELEASE_TAG");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-store-"));
try {
    const validVsix = path.join(tempDir, "emberprobe.vsix");
    const emptyVsix = path.join(tempDir, "empty.vsix");
    const missingVsix = path.join(tempDir, "missing.vsix");
    fs.writeFileSync(validVsix, "vsix-bytes");
    fs.writeFileSync(emptyVsix, "");

    for (const [target, expectedPkg, expectedFlag] of [
        ["marketplace", VSCE_PACKAGE, "--oidc"],
        ["openvsx", OVSX_PACKAGE, "--trusted-publishing"]
    ]) {
        const linuxCmd = buildStoreCommand(target, DEFAULT_VSIX_PATH, "linux");
        assert.strictEqual(linuxCmd.command, "npx");
        assert.deepStrictEqual(linuxCmd.args, [
            "--yes",
            expectedPkg,
            "publish",
            expectedFlag,
            "--skip-duplicate",
            "--packagePath",
            DEFAULT_VSIX_PATH
        ]);
        assert.strictEqual(buildStoreCommand(target, DEFAULT_VSIX_PATH, "win32").command, "npx.cmd");

        const calls = [];
        const result = publishStore(
            target,
            "v1.2.3",
            (command, args, execOptions) => {
                calls.push({ command, args, env: execOptions.env });
            },
            {
                vsixPath: validVsix,
                platform: "linux",
                env: { PATH: "/usr/bin", VSCE_PAT: "secret-a", OVSX_PAT: "secret-b" }
            }
        );
        assert.deepStrictEqual(result, { target, published: true, version: "1.2.3", vsixPath: validVsix });
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].command, "npx");
        assert.deepStrictEqual(calls[0].args, [
            "--yes",
            expectedPkg,
            "publish",
            expectedFlag,
            "--skip-duplicate",
            "--packagePath",
            validVsix
        ]);
        assert.strictEqual(calls[0].env.PATH, "/usr/bin");
        assert.ok(!Object.hasOwn(calls[0].env, "VSCE_PAT"));
        assert.ok(!Object.hasOwn(calls[0].env, "OVSX_PAT"));

        for (const prereleaseTag of ["v1.2.3-alpha.1", "v1.2.3-beta.2", "v1.2.3-rc.1"]) {
            let called = false;
            const skipped = publishStore(
                target,
                prereleaseTag,
                () => {
                    called = true;
                },
                { vsixPath: missingVsix }
            );
            assert.deepStrictEqual(skipped, { target, published: false, reason: "prerelease" });
            assert.strictEqual(called, false);
        }

        let rebuildCalled = false;
        const skippedRebuild = publishStore(
            target,
            "v1.2.3",
            () => {
                rebuildCalled = true;
            },
            { rebuild: true, vsixPath: missingVsix }
        );
        assert.deepStrictEqual(skippedRebuild, { target, published: false, reason: "rebuild" });
        assert.strictEqual(rebuildCalled, false);

        let stringRebuildCalled = false;
        const stringRebuild = publishStore(
            target,
            "v1.2.3",
            () => {
                stringRebuildCalled = true;
            },
            { rebuild: "true", vsixPath: validVsix }
        );
        assert.strictEqual(stringRebuild.published, true);
        assert.strictEqual(stringRebuildCalled, true);

        for (const badPath of [missingVsix, emptyVsix]) {
            let missingCalled = false;
            throwsCode(
                () =>
                    publishStore(
                        target,
                        "v1.2.3",
                        () => {
                            missingCalled = true;
                        },
                        { vsixPath: badPath }
                    ),
                "MISSING_VSIX"
            );
            assert.strictEqual(missingCalled, false);
        }

        assert.throws(
            () =>
                publishStore(
                    target,
                    "v1.2.3",
                    () => {
                        throw new Error("oidc exchange failed");
                    },
                    { vsixPath: validVsix }
                ),
            /oidc exchange failed/
        );
    }

    const sanitized = buildChildEnv({ KEEP: "1", VSCE_PAT: "x", OVSX_PAT: "y" });
    assert.deepStrictEqual(sanitized, { KEEP: "1" });
    throwsCode(() => publishStore("unknown", "v1.2.3", () => {}), "INVALID_STORE_TARGET");
    throwsCode(() => buildStoreCommand("unknown"), "INVALID_STORE_TARGET");
    throwsCode(() => publishStore("marketplace", "main", () => {}), "INVALID_RELEASE_TAG");
    throwsCode(() => publishStore("openvsx", "v1.2.3-nightly.1", () => {}), "INVALID_RELEASE_TAG");
} finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
}

scenario("both stores publish the same complete, preflighted platform set", () => {
    for (const target of ["marketplace", "openvsx"]) {
        const checked = [];
        let received;
        const options = {
            vsixPaths: RELEASE_VSIX_PATHS,
            assertVsix: (file) => checked.push(file)
        };
        const result = publishStore(
            target,
            "v1.2.3",
            (_command, args) => {
                assert.deepStrictEqual(checked, RELEASE_VSIX_PATHS);
                received = args.slice(args.indexOf("--packagePath") + 1);
            },
            options
        );
        assert.deepStrictEqual(received, RELEASE_VSIX_PATHS);
        assert.deepStrictEqual(result.vsixPaths, RELEASE_VSIX_PATHS);
        assert.throws(
            () =>
                publishStore(target, "v1.2.3", () => assert.fail("Unexpected publication"), {
                    ...options,
                    assertVsix(file) {
                        if (file === RELEASE_VSIX_PATHS[2]) throw new Error("macOS package missing");
                    }
                }),
            /macOS package missing/
        );
    }
});

async function testJetBrainsPublishing() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-jetbrains-"));
    try {
        fs.mkdirSync(path.join(tempDir, "dist"));
        for (const file of clionPaths) fs.writeFileSync(path.join(tempDir, file), "zip-bytes");
        const versions = ["1.2.3-windows-x86_64", "1.2.3-linux-x86_64", "1.2.3-mac-arm64"];
        const queries = [];

        const linuxJb = buildJetBrainsCommand(clionPaths[0], "linux", tempDir);
        assert.strictEqual(linuxJb.command, path.join(tempDir, "clion", "plugin", "gradlew"));
        assert.deepStrictEqual(linuxJb.args, [
            "-p",
            "clion/plugin",
            "publishPlugin",
            `-PpublishArchiveFile=${path.resolve(tempDir, clionPaths[0])}`,
            "--no-daemon"
        ]);
        assert.strictEqual(
            buildJetBrainsCommand(clionPaths[0], "win32", tempDir).command,
            path.join(tempDir, "clion", "plugin", "gradlew.bat")
        );

        const jbCalls = [];
        const jbResult = await publishJetBrains(
            "v1.2.3",
            (command, args, execOptions) => {
                jbCalls.push({ command, args, cwd: execOptions.cwd, env: execOptions.env });
            },
            {
                root: tempDir,
                fetch: async (url, init) => {
                    assert.strictEqual(url.origin + url.pathname, "https://plugins.jetbrains.com/api/plugins/updates");
                    queries.push(url.searchParams.get("version"));
                    assert.deepStrictEqual(Object.fromEntries(url.searchParams), {
                        xmlId: "com.bakesheep.emberprobe",
                        family: "intellij",
                        version: versions[queries.length - 1]
                    });
                    assert.strictEqual(init.headers.Authorization, "Bearer perm-test-token");
                    assert.strictEqual(init.redirect, "error");
                    return Response.json([
                        { id: 1, version: url.searchParams.get("version"), channel: "beta" },
                        { id: 2, version: "1.2.2", channel: "" }
                    ]);
                },
                platform: "linux",
                env: {
                    PATH: "/usr/bin",
                    JETBRAINS_MARKETPLACE_TOKEN: "perm-test-token",
                    VSCE_PAT: "secret-a",
                    OVSX_PAT: "secret-b"
                }
            }
        );
        assert.deepStrictEqual(jbResult, {
            target: "jetbrains",
            published: true,
            version: "1.2.3",
            uploaded: versions
        });
        assert.deepStrictEqual(queries, versions);
        assert.deepStrictEqual(
            jbCalls.map(({ args }) => args[3]),
            clionPaths.map((file) => `-PpublishArchiveFile=${path.resolve(tempDir, file)}`)
        );
        assert.strictEqual(jbCalls[0].cwd, tempDir);
        assert.strictEqual(jbCalls[0].env.JETBRAINS_MARKETPLACE_TOKEN, "perm-test-token");
        assert.ok(!Object.hasOwn(jbCalls[0].env, "VSCE_PAT"));
        assert.ok(!Object.hasOwn(jbCalls[0].env, "OVSX_PAT"));
        assert.deepStrictEqual(
            buildJetBrainsChildEnv({ JETBRAINS_MARKETPLACE_TOKEN: "t", VSCE_PAT: "x", OVSX_PAT: "y" }),
            {
                JETBRAINS_MARKETPLACE_TOKEN: "t"
            }
        );

        for (const prereleaseTag of ["v1.2.3-alpha.1", "v1.2.3-beta.2", "v1.2.3-rc.1"]) {
            let called = false;
            const skipped = await publishJetBrains(
                prereleaseTag,
                () => {
                    called = true;
                },
                { root: tempDir, env: {} }
            );
            assert.deepStrictEqual(skipped, { target: "jetbrains", published: false, reason: "prerelease" });
            assert.strictEqual(called, false);
        }

        {
            let called = false;
            const skipped = await publishJetBrains(
                "v1.2.3",
                () => {
                    called = true;
                },
                { root: tempDir, rebuild: true, env: {} }
            );
            assert.deepStrictEqual(skipped, { target: "jetbrains", published: false, reason: "rebuild" });
            assert.strictEqual(called, false);
        }

        await rejectsCode(
            () =>
                publishJetBrains("v1.2.3", () => assert.fail("Unexpected JetBrains publish"), {
                    root: tempDir,
                    env: {}
                }),
            "MISSING_JETBRAINS_TOKEN"
        );
        const last = path.join(tempDir, clionPaths.at(-1));
        for (const invalid of [() => fs.truncateSync(last), () => fs.unlinkSync(last)]) {
            invalid();
            await rejectsCode(
                publishJetBrains("v1.2.3", () => assert.fail("Unexpected upload"), {
                    root: tempDir,
                    fetch: () => assert.fail("Archive preflight must precede lookup"),
                    env: { JETBRAINS_MARKETPLACE_TOKEN: "tok" }
                }),
                "MISSING_CLION_ARCHIVE"
            );
        }
        await rejectsCode(() => publishJetBrains("main", () => {}), "INVALID_RELEASE_TAG");
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

async function testJetBrainsRetry() {
    const options = {
        env: { JETBRAINS_MARKETPLACE_TOKEN: "test" },
        assertArchive() {}
    };
    const skip = () => assert.fail("Unexpected upload");
    for (const approve of [true, false]) {
        const result = await publishJetBrains("v1.2.3", skip, {
            ...options,
            fetch: async (url) =>
                Response.json([{ id: 42, version: url.searchParams.get("version"), channel: "", approve }])
        });
        assert.deepStrictEqual(result, {
            target: "jetbrains",
            published: false,
            reason: "already-submitted",
            version: "1.2.3"
        });
    }
    const retried = [];
    await publishJetBrains("v1.2.3", (_, args) => retried.push(args[3]), {
        ...options,
        fetch: async () =>
            Response.json([
                { id: 1, version: "1.2.3-windows-x86_64", channel: "" },
                { id: 2, version: "1.2.3-mac-arm64", channel: null }
            ])
    });
    assert.deepStrictEqual(retried, [`-PpublishArchiveFile=${path.resolve(clionPaths[1])}`]);
    for (const response of [new Response(null, { status: 403 }), Response.json({}), Response.json([{}])]) {
        await rejectsCode(
            publishJetBrains("v1.2.3", skip, { ...options, fetch: async () => response }),
            "JETBRAINS_LOOKUP_FAILED"
        );
    }
    await assert.rejects(
        publishJetBrains(
            "v1.2.3",
            () => {
                throw new Error("upload failed");
            },
            { ...options, fetch: async () => Response.json([]) }
        ),
        /upload failed/
    );
}

async function testClionArchive() {
    const crypto = require("node:crypto");
    const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-clion-verify-"));
    const writeFixture = (rel, content) => {
        const full = path.join(workDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    };
    const buildZip = async (zipFile, entries) => {
        const out = new yazl.ZipFile();
        const done = pipeline(out.outputStream, fs.createWriteStream(zipFile));
        for (const [name, content, mode] of entries) {
            out.addBuffer(Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"), name, {
                mode: mode ?? 0o100644
            });
        }
        out.end();
        await done;
    };
    try {
        const version = "1.2.3";
        writeFixture("package.json", JSON.stringify({ version }));
        writeFixture("LICENSE", "MIT");
        writeFixture("THIRD_PARTY_NOTICES.md", "notices");
        writeFixture("src/samplingClock.js", "// clock");
        writeFixture("resources/deployment.schema.json", "{}");
        writeFixture("resources/openocd-targets-manifest.json", "{}");
        writeFixture("resources/openocd-win32-x64.tar.gz", "openocd-win");
        writeFixture("resources/openocd-linux-x64.tar.gz", "openocd-linux");
        writeFixture("resources/openocd-darwin-arm64.tar.gz", "openocd-mac");
        const legalFiles = [
            ...[
                ...PATCHES,
                "README.md",
                "build-lock.json",
                "build.sh",
                "build-darwin.sh",
                "prepare-build.js",
                "rebuild.sh"
            ].map((file) => `native/openocd/${file}`),
            "native/vendor/libwdi/COPYING"
        ];
        for (const file of [...legalFiles, "native/vendor/libwdi/COPYING-LGPL"]) writeFixture(file, file);
        writeFixture(`resources/elf-wasm/${WASM_FILE}`, Buffer.from([0x00, 0x61, 0x73, 0x6d]));
        writeFixture("resources/elf-wasm/manifest.json", "{}");
        writeFixture("resources/elf-wasm/THIRD_PARTY_NOTICES.txt", "elf-notices");
        for (const f of [
            "manifest.json",
            "LICENSE",
            "THIRD_PARTY_LICENSES.txt",
            "win32-x64/xrdap_ffi.dll",
            "linux-x64/libxrdap_ffi.so"
        ]) {
            writeFixture(`resources/xrdap/${f}`, `xrdap-${f}`);
        }
        for (const f of CLION_HOST_FILES) writeFixture(`clion/host/${f}`, `// ${f}`);
        for (const f of DIST_BUNDLES) {
            writeFixture(
                `dist/${f}`,
                f === "buildInfo.json" ? JSON.stringify({ version, officialRelease: true }) : `// ${f}`
            );
        }
        for (const f of [...KOFFI_FILES, ...KOFFI_BINARIES]) {
            writeFixture(`dist/sampling-timer/node_modules/${f}`, `koffi-${f}`);
        }
        const helperExe = Buffer.from("driver-helper-exe");
        const libwdiDll = Buffer.from("libwdi-dll");
        writeFixture("resources/driver-helper/win32-x64/emberprobe-driver-helper.exe", helperExe);
        writeFixture("resources/driver-helper/win32-x64/libwdi.dll", libwdiDll);
        writeFixture(
            "resources/driver-helper/win32-x64/manifest.json",
            JSON.stringify({
                version: 1,
                files: [
                    { name: "emberprobe-driver-helper.exe", sha256: sha(helperExe) },
                    { name: "libwdi.dll", sha256: sha(libwdiDll) }
                ]
            })
        );
        for (const platform of RELEASE_VSIX_TARGETS) {
            const bin = `emberprobe-probe-rs${platform.startsWith("win32-") ? ".exe" : ""}`;
            const binBuf = Buffer.from(`probe-rs-${platform}`);
            writeFixture(`resources/probe-rs/${platform}/${bin}`, binBuf);
            writeFixture(
                `resources/probe-rs/${platform}/manifest.json`,
                JSON.stringify({ protocol: 1, file: bin, sha256: sha(binBuf) })
            );
            writeFixture(`resources/probe-rs/${platform}/THIRD_PARTY_NOTICES.txt`, "probe-rs-notices");
        }

        const collectZipEntries = async (overrides = {}) => {
            const { target, os, arch, suffix } = overrides.variant || CLION_VARIANTS[1];
            const entries = [];
            if (!overrides.omitJar) {
                const jar = `emberprobe-clion/lib/emberprobe-clion-${version}.jar`;
                const file = path.join(workDir, "plugin.jar");
                const untilBuild = overrides.untilBuild ? ` until-build="${overrides.untilBuild}"` : "";
                await buildZip(file, [
                    [
                        "META-INF/plugin.xml",
                        `<idea-plugin>
                    <id>com.bakesheep.emberprobe</id>
                    <version>${version}-${overrides.suffix || suffix}</version>
                    <idea-version since-build="${overrides.sinceBuild || "261"}"${untilBuild}/>
                    <depends>com.intellij.modules.os.${os}</depends>
                    <depends>com.intellij.modules.arch.${overrides.arch || arch}</depends>
                    <change-notes><![CDATA[<a href="${overrides.url || openOcdSourceUrl(version)}">Source</a>]]></change-notes>
                </idea-plugin>`
                    ]
                ]);
                entries.push([jar, fs.readFileSync(file)]);
            }
            const addRuntime = (rel, mode) => {
                const full = path.join(workDir, rel);
                const content = overrides.contents?.[rel] ?? fs.readFileSync(full);
                const resolvedMode = overrides.modes?.[rel] ?? mode;
                entries.push([`${RUNTIME_PREFIX}${rel}`, content, resolvedMode]);
            };
            addRuntime("package.json");
            addRuntime("LICENSE");
            addRuntime("THIRD_PARTY_NOTICES.md");
            addRuntime("src/samplingClock.js");
            addRuntime("resources/deployment.schema.json");
            addRuntime("resources/openocd-targets-manifest.json");
            for (const file of legalFiles) addRuntime(file);
            addRuntime(`resources/openocd-${target}.tar.gz`);
            for (const f of [WASM_FILE, "manifest.json", "THIRD_PARTY_NOTICES.txt"]) {
                addRuntime(`resources/elf-wasm/${f}`);
            }
            for (const f of ["manifest.json", "LICENSE", "THIRD_PARTY_LICENSES.txt"])
                addRuntime(`resources/xrdap/${f}`);
            if (target === "linux-x64") addRuntime("resources/xrdap/linux-x64/libxrdap_ffi.so");
            if (target === "win32-x64") {
                addRuntime("resources/xrdap/win32-x64/xrdap_ffi.dll");
                addRuntime("native/vendor/libwdi/COPYING-LGPL");
                for (const f of ["manifest.json", "emberprobe-driver-helper.exe", "libwdi.dll"]) {
                    addRuntime(`resources/driver-helper/win32-x64/${f}`);
                }
            }
            for (const f of CLION_HOST_FILES) addRuntime(`clion/host/${f}`);
            for (const f of DIST_BUNDLES) addRuntime(`dist/${f}`);
            for (const f of [...KOFFI_FILES, ...KOFFI_BINARIES.filter((file) => file.includes(target))]) {
                addRuntime(`dist/sampling-timer/node_modules/${f}`);
            }
            const bin = target === "win32-x64" ? "emberprobe-probe-rs.exe" : "emberprobe-probe-rs";
            addRuntime(`resources/probe-rs/${target}/${bin}`, 0o100755);
            addRuntime(`resources/probe-rs/${target}/manifest.json`);
            addRuntime(`resources/probe-rs/${target}/THIRD_PARTY_NOTICES.txt`);
            if (overrides.extra) entries.push([RUNTIME_PREFIX + overrides.extra, "forbidden"]);
            return entries;
        };

        const verifyOpts = {
            root: workDir,
            target: "linux-x64",
            release: true,
            releaseTag: `v${version}`,
            verifyElf: () => ({}),
            verifyOpenOcd: async () => ({
                archives: RELEASE_VSIX_TARGETS.map((platform) => ({
                    file: `openocd-${platform}.tar.gz`,
                    platform
                })),
                source: { file: "native/openocd/emberprobe-openocd-source.tar.gz" }
            })
        };

        const validZip = path.join(workDir, "valid.zip");
        for (const variant of CLION_VARIANTS) {
            await buildZip(validZip, await collectZipEntries({ variant }));
            const ok = await verifyClionPlugin(validZip, { ...verifyOpts, target: variant.target });
            assert.deepStrictEqual(ok, {
                version,
                jar: `emberprobe-clion/lib/emberprobe-clion-${version}.jar`,
                officialRelease: true
            });
        }
        await scenario("Reject missing or changed macOS OpenOCD in the CLion ZIP", async () => {
            const target = "darwin-arm64";
            const variant = CLION_VARIANTS.find((item) => item.target === target);
            const entries = await collectZipEntries({ variant });
            const name = RUNTIME_PREFIX + "resources/openocd-darwin-arm64.tar.gz";
            await buildZip(
                validZip,
                entries.filter(([file]) => file !== name)
            );
            await assert.rejects(verifyClionPlugin(validZip, { ...verifyOpts, target }), /missing required files/);
            await buildZip(
                validZip,
                entries.map((entry) => (entry[0] === name ? [name, "corrupt"] : entry))
            );
            await assert.rejects(verifyClionPlugin(validZip, { ...verifyOpts, target }), /entry hash mismatch/);
        });
        for (const [overrides, failure] of [
            [{ arch: "arm64" }, /platform dependencies mismatch/],
            [{ suffix: "mac-arm64" }, /variant version mismatch/],
            [{ sinceBuild: "263" }, /minimum build mismatch/],
            [{ untilBuild: "262.*" }, /upper build limit/],
            [{ url: openOcdSourceUrl("1.2.2") }, /Missing OpenOCD source link/],
            [{ extra: source.file }, /separate Release asset/],
            ...[
                "resources/openocd-win32-x64.tar.gz",
                "resources/probe-rs/darwin-arm64/manifest.json",
                "resources/driver-helper/win32-x64/libwdi.dll",
                "resources/xrdap/win32-x64/xrdap_ffi.dll",
                "dist/sampling-timer/node_modules/@koromix/koffi-win32-x64/index.js"
            ].map((extra) => [{ extra }, /Unexpected linux-x64 file/])
        ]) {
            await buildZip(validZip, await collectZipEntries(overrides));
            await assert.rejects(verifyClionPlugin(validZip, verifyOpts), failure);
        }

        const noJarZip = path.join(workDir, "no-jar.zip");
        await buildZip(noJarZip, await collectZipEntries({ omitJar: true }));
        await assert.rejects(() => verifyClionPlugin(noJarZip, verifyOpts), /JAR missing or empty/);

        const noExecZip = path.join(workDir, "no-exec.zip");
        await buildZip(
            noExecZip,
            await collectZipEntries({ modes: { "resources/probe-rs/linux-x64/emberprobe-probe-rs": 0o100644 } })
        );
        await assert.rejects(() => verifyClionPlugin(noExecZip, verifyOpts), /executable mode missing/);

        const tamperedDriverZip = path.join(workDir, "tampered-driver.zip");
        await buildZip(
            tamperedDriverZip,
            await collectZipEntries({
                variant: CLION_VARIANTS[0],
                contents: { "resources/driver-helper/win32-x64/emberprobe-driver-helper.exe": Buffer.from("tampered") }
            })
        );
        await assert.rejects(
            () => verifyClionPlugin(tamperedDriverZip, { ...verifyOpts, target: "win32-x64" }),
            /hash mismatch/
        );

        const wrongOfficialZip = path.join(workDir, "wrong-official.zip");
        await buildZip(
            wrongOfficialZip,
            await collectZipEntries({
                contents: { "dist/buildInfo.json": Buffer.from(JSON.stringify({ version, officialRelease: false })) }
            })
        );
        await assert.rejects(() => verifyClionPlugin(wrongOfficialZip, verifyOpts), /officialRelease mismatch/);
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

async function run() {
    await scenario("Publish the verified JetBrains archive only for stable releases", testJetBrainsPublishing);
    await scenario("Skip confirmed JetBrains submissions and propagate lookup and upload errors", testJetBrainsRetry);
    await scenario("Validate CLion runtime files, permissions, hashes and version markers", testClionArchive);
    console.log("Workflow and release behavior tests passed");
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
