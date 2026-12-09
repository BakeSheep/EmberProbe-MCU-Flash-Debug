"use strict";
const fs = require("fs");
const path = require("path");

// Stable X.Y.Z, or a numbered alpha/beta/rc prerelease of it.
const RELEASE_VERSION_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.[1-9]\d*)?$/;

function releaseError(code, message, details) {
    return Object.assign(new Error(message), { code, details });
}

function parseReleaseTag(value) {
    const tag = String(value || "").trim();
    const version = tag.slice(1);
    if (!tag.startsWith("v") || !RELEASE_VERSION_RE.test(version)) {
        throw releaseError(
            "INVALID_RELEASE_TAG",
            `Expected a release tag like v1.2.3 or v1.2.3-beta.1, received ${tag || "(empty)"}`
        );
    }
    return { tag, version, prerelease: version.includes("-") };
}

function validateRelease(root, value) {
    const release = parseReleaseTag(value);
    const { tag, version } = release;
    const readText = (file) => fs.readFileSync(path.join(root, file), "utf8");
    const readJson = (file) => JSON.parse(readText(file));
    const pkg = readJson("package.json");

    if (pkg.version !== version) {
        throw releaseError(
            "RELEASE_VERSION_MISMATCH",
            `Tag ${tag} does not match package.json version ${pkg.version}`,
            { tag, packageVersion: pkg.version }
        );
    }

    const lock = readJson("package-lock.json");
    const mismatches = [];
    if (lock.version !== version) mismatches.push("package-lock.json version");
    if (lock.packages?.[""]?.version !== version) mismatches.push("package-lock.json root package version");
    if (!readText("README.md").includes(`current extension version is \`${version}\``)) {
        mismatches.push("README.md version");
    }
    if (!readText("README_ZH.md").includes(`当前扩展版本为 \`${version}\``)) {
        mismatches.push("README_ZH.md version");
    }

    const escapedVersion = version.replace(/\./g, "\\.");
    const releaseHeading = new RegExp(`^## \\[${escapedVersion}\\] - \\d{4}-\\d{2}-\\d{2}$`, "mu");
    if (!releaseHeading.test(readText("CHANGELOG.md"))) mismatches.push("CHANGELOG.md release heading");

    if (mismatches.length) {
        throw releaseError(
            "RELEASE_METADATA_MISMATCH",
            `Release metadata for ${version} is inconsistent: ${mismatches.join(", ")}`,
            { version, mismatches }
        );
    }

    return release;
}

if (require.main === module) {
    try {
        const result = validateRelease(path.resolve(__dirname, ".."), process.argv[2] || process.env.GITHUB_REF_NAME);
        const kind = result.prerelease ? "prerelease" : "release";
        console.log(`Validated ${kind} ${result.tag} for version ${result.version}`);
    } catch (error) {
        console.error(`${error.code || "RELEASE_VALIDATION_ERROR"}: ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { RELEASE_VERSION_RE, parseReleaseTag, validateRelease };
