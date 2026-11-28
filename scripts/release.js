"use strict";
const fs = require("fs");
const path = require("path");
const { RELEASE_VERSION_RE } = require("./validate-release");

const DEV_VERSION_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function validateVersion(value) {
    const version = String(value || "").trim();
    if (!RELEASE_VERSION_RE.test(version)) {
        throw Object.assign(new Error(`Invalid release version (X.Y.Z or X.Y.Z-beta.N): ${value || "(empty)"}`), {
            code: "INVALID_VERSION"
        });
    }
    return version;
}

function validateDevVersion(value) {
    const version = String(value || "").trim();
    if (!DEV_VERSION_RE.test(version)) {
        throw Object.assign(new Error(`Invalid development version (X.Y.Z): ${value || "(empty)"}`), {
            code: "INVALID_DEV_VERSION"
        });
    }
    return version;
}

function replaceVersionLine(text, pattern, version, file) {
    if (!pattern.test(text)) {
        throw Object.assign(new Error(`Could not find the version marker in ${file}`), {
            code: "VERSION_MARKER_MISSING",
            file
        });
    }
    return text.replace(pattern, (match) => match.replace(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/, version));
}

function updateManifestFiles(read, add, version) {
    const pkg = JSON.parse(read("package.json"));
    pkg.version = version;
    add("package.json", JSON.stringify(pkg, null, 2) + "\n");

    const lock = JSON.parse(read("package-lock.json"));
    lock.version = version;
    if (!lock.packages || !lock.packages[""]) {
        throw Object.assign(new Error("package-lock.json has no root package"), { code: "LOCK_ROOT_MISSING" });
    }
    lock.packages[""].version = version;
    add("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
}

function applyChanges(root, files, read, dryRun) {
    const changed = [];
    for (const [file, content] of files) {
        if (read(file) === content) continue;
        changed.push(file);
        if (!dryRun) fs.writeFileSync(path.join(root, file), content);
    }
    return changed;
}

function bumpDevVersion(root, nextVersion, options = {}) {
    const version = validateDevVersion(nextVersion);
    const files = new Map();
    const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
    const add = (file, content) => files.set(file, content);

    const changelog = read("CHANGELOG.md");
    if (changelog.includes(`## [${version}]`)) {
        throw Object.assign(new Error(`CHANGELOG already contains ${version}`), { code: "VERSION_EXISTS" });
    }

    updateManifestFiles(read, add, version);
    const changed = applyChanges(root, files, read, !!options.dryRun);
    return {
        version,
        dryRun: !!options.dryRun,
        changed
    };
}

function prepareRelease(root, nextVersion, options = {}) {
    const version = validateVersion(nextVersion);
    const date = String(options.date || new Date().toISOString().slice(0, 10));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw Object.assign(new Error(`Invalid release date: ${date}`), { code: "INVALID_RELEASE_DATE" });
    }

    const files = new Map();
    const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
    const add = (file, content) => files.set(file, content);

    updateManifestFiles(read, add, version);

    add(
        "README.md",
        replaceVersionLine(
            read("README.md"),
            /当前扩展版本为 `\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`/,
            version,
            "README.md"
        )
    );
    add(
        "README_EN.md",
        replaceVersionLine(
            read("README_EN.md"),
            /current extension version is `\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`/i,
            version,
            "README_EN.md"
        )
    );

    let changelog = read("CHANGELOG.md");
    if (changelog.includes(`## [${version}]`)) {
        throw Object.assign(new Error(`CHANGELOG already contains ${version}`), { code: "VERSION_EXISTS" });
    }
    // A stable release absorbs its own prerelease sections so the stable entry lists every change.
    const prereleases = [];
    if (!version.includes("-")) {
        const escapedVersion = version.replace(/\./g, "\\.");
        const section = new RegExp(
            `\\n## \\[(${escapedVersion}-[^\\]]+)\\] - \\d{4}-\\d{2}-\\d{2}([\\s\\S]*?)(?=\\n## \\[|$)`,
            "gu"
        );
        changelog = changelog.replace(section, (_match, name, body) => {
            prereleases.push({ name, notes: body.trim() });
            return "";
        });
    }
    // Capture right after the heading: a leading \s* would eat the newline before the next
    // heading and pull that whole section into an empty Unreleased section.
    const unreleasedSection = /## \[Unreleased\]([\s\S]*?)(?=\n## \[|$)/;
    const unreleased = changelog.match(unreleasedSection);
    if (!unreleased) {
        throw Object.assign(new Error("CHANGELOG has no Unreleased section"), { code: "UNRELEASED_MISSING" });
    }
    const notes = [unreleased[1].trim(), ...prereleases.map((entry) => entry.notes)].filter(Boolean).join("\n\n");
    if (!notes) {
        throw Object.assign(new Error("CHANGELOG Unreleased section is empty"), { code: "UNRELEASED_EMPTY" });
    }
    const releaseBlock = `## [Unreleased]\n\n## [${version}] - ${date}\n\n${notes}\n`;
    add(
        "CHANGELOG.md",
        changelog.replace(unreleasedSection, () => releaseBlock)
    );

    const changed = applyChanges(root, files, read, !!options.dryRun);
    return {
        version,
        date,
        dryRun: !!options.dryRun,
        changed,
        mergedPrereleases: prereleases.map((entry) => entry.name)
    };
}

function parseCli(argv) {
    const args = argv.slice();
    let version;
    let date;
    let dryRun = false;
    let dev = false;
    while (args.length) {
        const arg = args.shift();
        if (arg === "--dry-run") dryRun = true;
        else if (arg === "--dev") dev = true;
        else if (arg === "--date") date = args.shift();
        else if (arg.startsWith("-") || version !== undefined) {
            throw Object.assign(new Error(`Unknown argument: ${arg}`), { code: "UNKNOWN_ARGUMENT" });
        } else {
            version = arg;
        }
    }
    if (dev && date !== undefined) {
        throw Object.assign(new Error("--dev cannot be combined with --date"), { code: "INVALID_ARGUMENTS" });
    }
    return { version, date, dryRun, dev };
}

if (require.main === module) {
    try {
        const args = parseCli(process.argv.slice(2));
        const root = path.resolve(__dirname, "..");
        if (args.dev) {
            const result = bumpDevVersion(root, args.version, args);
            console.log(
                `${result.dryRun ? "Would update" : "Updated"} ${result.changed.join(", ") || "(no changes)"} for development version ${result.version} (v${result.version} beta)`
            );
        } else {
            const result = prepareRelease(root, args.version, args);
            console.log(
                `${result.dryRun ? "Would update" : "Updated"} ${result.changed.join(", ") || "(no changes)"} for ${result.version} (${result.date})`
            );
            if (result.mergedPrereleases.length) {
                console.log(`Merged CHANGELOG sections: ${result.mergedPrereleases.join(", ")}`);
            }
        }
    } catch (error) {
        console.error(`${error.code || "RELEASE_ERROR"}: ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { validateVersion, validateDevVersion, prepareRelease, bumpDevVersion, parseCli };
