"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");

function walk(directory, accept, files = []) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file, accept, files);
        else if (accept(file)) files.push(file);
    }
    return files;
}

const stripCode = (text) => text.replace(/^```[\s\S]*?^```/gmu, "");
const headingSlug = (heading) =>
    heading
        .replace(/[`*]/gu, "")
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s/gu, "-");

function anchorsOf(file) {
    const markdown = stripCode(fs.readFileSync(file, "utf8"));
    const headings = markdown.match(/^#{1,6} .+$/gmu) || [];
    const anchors = new Set(headings.map((line) => headingSlug(line.replace(/^#+ /u, ""))));
    for (const [, name] of markdown.matchAll(/<a\s+name="([^"]+)"\s*><\/a>/gu)) anchors.add(name);
    return anchors;
}

const isMarkdown = (file) => file.endsWith(".md");
const markdown = [
    ...["design", "development", "guide"].flatMap((section) => walk(path.join(root, "docs", section), isMarkdown)),
    ...["README.md", "README_ZH.md", "native/openocd/README.md", "test/hil/README.md"].map((file) =>
        path.join(root, file)
    )
];

for (const file of markdown) {
    const label = path.relative(root, file);
    const text = stripCode(fs.readFileSync(file, "utf8"));
    for (const [, link] of text.matchAll(/\]\(([^)\s]+)\)/gu)) {
        if (/^[a-z][a-z0-9+.-]*:/iu.test(link)) continue;
        const [target, anchor] = link.split("#");
        // The published README describes the assets in its release.
        if (label === "README_ZH.md" && text.includes("当前扩展版本为 `0.9.5`") && target === "skills/") continue;
        const resolved = target ? path.resolve(path.dirname(file), target) : file;
        assert.ok(fs.existsSync(resolved), `${label} links to missing ${link}`);
        if (anchor && resolved.endsWith(".md")) {
            assert.ok(anchorsOf(resolved).has(anchor), `${label} links to missing heading ${link}`);
        }
    }
}

// Plain-text paths in project instructions, sources and the manifest.
const plainText = [
    ...["AGENTS.md", "CLAUDE.md", "THIRD_PARTY_NOTICES.md", "package.json"].map((file) => path.join(root, file)),
    ...walk(path.join(root, "src"), (file) => file.endsWith(".js"))
];
for (const file of plainText) {
    for (const [reference] of fs.readFileSync(file, "utf8").matchAll(/(?<![\w/.-])docs\/[\w./-]+\.(?:md|png|gif)/gu)) {
        assert.ok(fs.existsSync(path.join(root, reference)), `${path.relative(root, file)} names missing ${reference}`);
    }
}

// Pages stay grouped by reader.
const allowedRoots = new Set(["design", "development", "guide", "images", "records"]);
for (const entry of fs.readdirSync(path.join(root, "docs"))) {
    assert.ok(allowedRoots.has(entry), `docs/${entry} belongs in a reader directory`);
}

// The user guide stays small: flat, at most seven pages.
const guide = fs.readdirSync(path.join(root, "docs", "guide"), { withFileTypes: true });
assert.ok(
    guide.every((entry) => entry.isFile() && entry.name.endsWith(".md")),
    "docs/guide must be flat"
);
assert.ok(guide.length <= 7, `docs/guide has ${guide.length} pages, at most 7 allowed`);

console.log("Docs link tests passed");
