"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const readText = (file) => fs.readFileSync(path.join(root, file), "utf8");

const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
const changelog = readText("CHANGELOG.md");
const readmeZh = readText("README.md");
const readmeEn = readText("README_EN.md");
const gitAttributes = readText(".gitattributes");

const icon = fs.readFileSync(path.join(root, pkg.icon));
assert.ok(icon.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), "extension icon must be PNG");
assert.strictEqual(icon.toString("ascii", 12, 16), "IHDR", "extension icon must start with a PNG image header");
const iconWidth = icon.readUInt32BE(16);
const iconHeight = icon.readUInt32BE(20);
assert.ok(
    iconWidth >= 128 && iconHeight >= 128 && iconWidth <= 1024 && iconHeight <= 1024,
    `extension icon must be between 128x128 and 1024x1024 pixels for Marketplace publishing, got ${iconWidth}x${iconHeight}`
);

assert.strictEqual(lock.version, pkg.version, "package-lock top-level version must match package.json");
assert.strictEqual(lock.packages[""].version, pkg.version, "package-lock root package version must match package.json");
assert.ok(changelog.includes(`## [${pkg.version}]`), `CHANGELOG must contain a ${pkg.version} release heading`);
assert.ok(
    readmeEn.includes(`current extension version is \`${pkg.version}\``),
    "English README must report the package version"
);
assert.ok(readmeZh.includes(`当前扩展版本为 \`${pkg.version}\``), "Chinese README must report the package version");
assert.ok(pkg.files.includes("README.md"), "published package must include Chinese documentation");
assert.ok(pkg.files.includes("README_EN.md"), "published package must include English documentation");
for (const script of ["release:prepare", "quality", "test:e2e", "test:hil"]) {
    assert.ok(pkg.scripts[script], `package.json must expose the ${script} workflow`);
}
assert.match(
    require("../scripts/package-platform-vsix").vsceArgs("test.vsix").join(" "),
    /--allow-unused-files-pattern/u,
    "package workflow must tolerate optional platform-specific native helper files"
);
assert.ok(
    gitAttributes.split(/\r?\n/u).includes("* text=auto eol=lf"),
    ".gitattributes must keep CI-formatted text files on LF across platforms"
);

// Compatibility layers must be removed before the release they are scheduled to leave in (scripts/compat-layers.js).
const { COMPAT_LAYERS, reachedRemoval } = require("../scripts/compat-layers");
const overdue = COMPAT_LAYERS.filter((layer) => reachedRemoval(pkg.version, layer.removeIn));
assert.deepStrictEqual(
    overdue.map((layer) => `${layer.id} (remove in ${layer.removeIn})`),
    [],
    `version ${pkg.version} still ships compatibility layers scheduled for removal`
);

assert.ok(pkg.files.includes("dist/mcp-server.js"), "published package must include the MCP server");
assert.ok(
    pkg.files.every((file) => !file.startsWith("skills/")),
    "retired Skill files must stay out of the VSIX"
);

assert.ok(
    !readmeZh.includes("无法加入采样（暂不展开成员）"),
    "Chinese README must not describe composite sampling as unsupported"
);
assert.ok(
    !readmeEn.includes("members are not expanded yet"),
    "English README must not describe composite sampling as unsupported"
);

console.log("Release consistency tests passed");
