"use strict";

const fs = require("fs");
const path = require("path");

const ROOT_DIR = path.join(__dirname, "..");
const DIST_JS = path.join(ROOT_DIR, "dist", "rttPanelXterm.js");
const DIST_CSS = path.join(ROOT_DIR, "dist", "rttPanelXterm.css");
const ENTRY_FILE = path.join(ROOT_DIR, "scripts", "rtt-xterm-entry.js");
const PACKAGE_FILE = path.join(ROOT_DIR, "package.json");
const LOCK_FILE = path.join(ROOT_DIR, "package-lock.json");
const SOURCE_CSS = path.join(ROOT_DIR, "node_modules", "@xterm", "xterm", "css", "xterm.css");

let cached = null;

// Prevent any literal closing script tag inside the bundled vendor script from prematurely ending <script>.
function sanitizeScriptForHtml(source) {
    return String(source || "").replace(/<\/script/gi, "<\\/script");
}

function isDistFresh() {
    if (!fs.existsSync(DIST_JS) || !fs.existsSync(DIST_CSS)) return false;
    if (!fs.existsSync(ENTRY_FILE)) return true; // Packaged VSIX only ships dist/.
    const distMtime = Math.min(fs.statSync(DIST_JS).mtimeMs, fs.statSync(DIST_CSS).mtimeMs);
    const sourceMtime = Math.max(
        fs.statSync(ENTRY_FILE).mtimeMs,
        fs.existsSync(SOURCE_CSS) ? fs.statSync(SOURCE_CSS).mtimeMs : 0,
        fs.existsSync(PACKAGE_FILE) ? fs.statSync(PACKAGE_FILE).mtimeMs : 0,
        fs.existsSync(LOCK_FILE) ? fs.statSync(LOCK_FILE).mtimeMs : 0
    );
    return distMtime >= sourceMtime;
}

function buildInMemory() {
    const esbuild = require("esbuild");
    const result = esbuild.buildSync({
        absWorkingDir: ROOT_DIR,
        entryPoints: [ENTRY_FILE],
        bundle: true,
        write: false,
        platform: "browser",
        format: "iife",
        target: "es2022",
        minify: true,
        legalComments: "eof"
    });
    const output = result.outputFiles?.[0];
    if (!output) throw new Error("Failed to build RTT xterm browser bundle");
    return {
        js: sanitizeScriptForHtml(output.text),
        css: fs.readFileSync(SOURCE_CSS, "utf8")
    };
}

function loadRttXtermAssets() {
    if (cached) return cached;
    if (isDistFresh()) {
        cached = {
            js: sanitizeScriptForHtml(fs.readFileSync(DIST_JS, "utf8")),
            css: fs.readFileSync(DIST_CSS, "utf8")
        };
        return cached;
    }
    cached = buildInMemory();
    return cached;
}

module.exports = { DIST_CSS, DIST_JS, ENTRY_FILE, SOURCE_CSS, isDistFresh, loadRttXtermAssets, sanitizeScriptForHtml };
