"use strict";

const fs = require("fs");
const path = require("path");

function isOfficialRelease(version, releaseTag) {
    return /^\d+\.\d+\.\d+$/.test(version) && releaseTag === `v${version}`;
}

function versionLabel(version, directory = __dirname) {
    if (!version) return "";
    let officialRelease = false;
    try {
        const buildInfo = JSON.parse(fs.readFileSync(path.join(directory, "buildInfo.json"), "utf8"));
        officialRelease = buildInfo.version === version && buildInfo.officialRelease === true;
    } catch {
        // Source runs and older packages have no build marker.
    }
    return `v${version}${officialRelease ? "" : " beta"}`;
}

function formatSiteVersion(version, changelog = fs.readFileSync(path.join(__dirname, "../CHANGELOG.md"), "utf8")) {
    const headings = changelog.matchAll(/^## \[([^\]\r\n]+)\] - \d{4}-\d{2}-\d{2}$/gmu);
    return [...headings].some(([, releasedVersion]) => releasedVersion === version) ? version : `${version} beta`;
}

module.exports = { isOfficialRelease, versionLabel, formatSiteVersion };
