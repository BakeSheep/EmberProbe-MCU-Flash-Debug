"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("node:crypto");
const { content } = require("../content");

const manifest = path.join(__dirname, "artwork.json");

// Keep the source icon, compact icon, responsive posters and rendered card together.
// A changed input triggers visual review and a new og.js run, not a version bump.
function artwork() {
    const hashes = {};
    const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
    for (const file of ["../media/icon.png", "assets/icon.png"])
        hashes[file] = hash(fs.readFileSync(path.resolve(__dirname, "..", file)));
    for (const lang of ["zh", "en"]) {
        const { subtitle, mediaNote } = content[lang];
        hashes[lang] = hash(JSON.stringify([subtitle, mediaNote]));
        for (const file of [`hero-${lang}.webp`, `hero-${lang}-narrow.webp`, `og-${lang}.jpg`])
            hashes[file] = hash(fs.readFileSync(path.join(__dirname, "../assets/media", file)));
    }
    return hashes;
}

module.exports = { manifest, artwork };
