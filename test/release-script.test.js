"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-release-"));
try {
    fs.writeFileSync(path.join(temp, "package.json"), JSON.stringify({ version: "1.2.3" }, null, 2) + "\n");
    fs.writeFileSync(
        path.join(temp, "package-lock.json"),
        JSON.stringify(
            {
                version: "1.2.3",
                packages: { "": { version: "1.2.3" } }
            },
            null,
            2
        ) + "\n"
    );
    fs.writeFileSync(path.join(temp, "README.md"), "当前扩展版本为 `1.2.3`。\n");
    fs.writeFileSync(path.join(temp, "README_EN.md"), "The current extension version is `1.2.3`.\n");
    fs.writeFileSync(
        path.join(temp, "CHANGELOG.md"),
        "# Change Log\n\n## [Unreleased]\n\n### Fixed\n\n- pending\n\n## [1.2.3] - 2026-01-01\n"
    );

    const {
        validateVersion,
        validateDevVersion,
        prepareRelease,
        bumpDevVersion,
        parseCli
    } = require("../scripts/release");
    assert.strictEqual(validateVersion("2.0.0"), "2.0.0");
    assert.strictEqual(validateVersion("2.0.0-beta.1"), "2.0.0-beta.1");
    assert.strictEqual(validateDevVersion("2.0.0"), "2.0.0");
    assert.throws(
        () => validateVersion("v2"),
        (error) => error.code === "INVALID_VERSION"
    );
    for (const devVersion of ["1.6.0-beta.1", "1.6.0-beta", "v1.6.0", ""]) {
        assert.throws(
            () => validateDevVersion(devVersion),
            (error) => error.code === "INVALID_DEV_VERSION",
            devVersion
        );
    }
    assert.deepStrictEqual(parseCli(["--dev", "1.6.0"]), {
        version: "1.6.0",
        date: undefined,
        dryRun: false,
        dev: true
    });
    assert.deepStrictEqual(parseCli(["1.6.0", "--dev", "--dry-run"]), {
        version: "1.6.0",
        date: undefined,
        dryRun: true,
        dev: true
    });
    assert.throws(
        () => parseCli(["--dev", "1.6.0", "--date", "2026-08-05"]),
        (error) => error.code === "INVALID_ARGUMENTS"
    );

    fs.mkdirSync(path.join(temp, "docs"));
    const record = path.join(temp, "docs", "record.md");
    fs.writeFileSync(record, "# record\n");
    assert.throws(
        () => parseCli(["1.3.0", "--no-clean-docs"]),
        (error) => error.code === "UNKNOWN_ARGUMENT"
    );
    const dryRun = prepareRelease(temp, "1.3.0", { date: "2026-07-30", dryRun: true });
    assert.ok(dryRun.changed.includes("package.json"));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(temp, "package.json"), "utf8")).version, "1.2.3");

    const result = prepareRelease(temp, "1.3.0", { date: "2026-07-30" });
    assert.ok(fs.existsSync(record), "release preparation keeps docs");
    assert.strictEqual(result.version, "1.3.0");
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(temp, "package.json"), "utf8")).version, "1.3.0");
    const lock = JSON.parse(fs.readFileSync(path.join(temp, "package-lock.json"), "utf8"));
    assert.strictEqual(lock.version, "1.3.0");
    assert.strictEqual(lock.packages[""].version, "1.3.0");
    assert.ok(fs.readFileSync(path.join(temp, "README.md"), "utf8").includes("`1.3.0`"));
    assert.ok(fs.readFileSync(path.join(temp, "README_EN.md"), "utf8").includes("`1.3.0`"));
    const changelog = fs.readFileSync(path.join(temp, "CHANGELOG.md"), "utf8");
    assert.ok(changelog.includes("## [1.3.0] - 2026-07-30"));
    assert.ok(changelog.indexOf("## [Unreleased]") < changelog.indexOf("## [1.3.0]"));

    assert.throws(
        () => prepareRelease(temp, "1.3.0", { date: "2026-07-30" }),
        (error) => error.code === "VERSION_EXISTS"
    );
    fs.writeFileSync(
        path.join(temp, "CHANGELOG.md"),
        changelog.replace("## [Unreleased]", "## [Unreleased]\n\n- pending")
    );
    prepareRelease(temp, "1.4.0", { date: "2026-07-31" });
    require("../scripts/validate-release").validateRelease(temp, "v1.4.0");

    const readChangelog = () => fs.readFileSync(path.join(temp, "CHANGELOG.md"), "utf8");
    const addUnreleased = (line) =>
        fs.writeFileSync(
            path.join(temp, "CHANGELOG.md"),
            readChangelog().replace("## [Unreleased]", `## [Unreleased]\n\n${line}`)
        );
    addUnreleased("- beta one");
    prepareRelease(temp, "1.5.0-beta.1", { date: "2026-08-01" });
    addUnreleased("- beta two");
    prepareRelease(temp, "1.5.0-beta.2", { date: "2026-08-02" });
    assert.ok(fs.readFileSync(path.join(temp, "README.md"), "utf8").includes("`1.5.0-beta.2`"));
    require("../scripts/validate-release").validateRelease(temp, "v1.5.0-beta.2");

    const stable = prepareRelease(temp, "1.5.0", { date: "2026-08-03" });
    assert.deepStrictEqual(stable.mergedPrereleases, ["1.5.0-beta.2", "1.5.0-beta.1"]);
    const merged = readChangelog();
    assert.ok(!merged.includes("1.5.0-beta"), "stable release absorbs its prerelease sections");
    assert.ok(merged.includes("## [1.5.0] - 2026-08-03\n\n- beta two\n\n- beta one\n\n## [1.4.0]"));
    assert.ok(fs.readFileSync(path.join(temp, "README_EN.md"), "utf8").includes("`1.5.0`"));
    require("../scripts/validate-release").validateRelease(temp, "v1.5.0");

    assert.throws(
        () => prepareRelease(temp, "1.6.0", { date: "2026-08-04" }),
        (error) => error.code === "UNRELEASED_EMPTY"
    );
    assert.throws(
        () => bumpDevVersion(temp, "1.5.0"),
        (error) => error.code === "VERSION_EXISTS"
    );
    const devDryRun = bumpDevVersion(temp, "1.6.0", { dryRun: true });
    assert.deepStrictEqual(devDryRun.changed, ["package.json", "package-lock.json"]);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(temp, "package.json"), "utf8")).version, "1.5.0");

    const devBump = bumpDevVersion(temp, "1.6.0");
    assert.strictEqual(devBump.version, "1.6.0");
    assert.deepStrictEqual(devBump.changed, ["package.json", "package-lock.json"]);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(temp, "package.json"), "utf8")).version, "1.6.0");
    const devLock = JSON.parse(fs.readFileSync(path.join(temp, "package-lock.json"), "utf8"));
    assert.strictEqual(devLock.version, "1.6.0");
    assert.strictEqual(devLock.packages[""].version, "1.6.0");
    assert.ok(fs.readFileSync(path.join(temp, "README.md"), "utf8").includes("`1.5.0`"));
    assert.ok(fs.readFileSync(path.join(temp, "README_EN.md"), "utf8").includes("`1.5.0`"));
    assert.ok(!readChangelog().includes("## [1.6.0]"));

    addUnreleased("- next feature");
    prepareRelease(temp, "1.6.0", { date: "2026-08-05" });
    require("../scripts/validate-release").validateRelease(temp, "v1.6.0");

    for (const version of ["2.0.0-preview.1", "2.0.0-beta", "2.0.0+build.1"]) {
        assert.throws(
            () => validateVersion(version),
            (error) => error.code === "INVALID_VERSION",
            version
        );
    }
    console.log("Release script tests passed");
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}
