"use strict";
const fs = require("fs/promises");
const path = require("path");

const PRESET_CONFIG_DIRS = {
    heavyA: ["config/heavy_2027"],
    heavyC: ["config/heavy_2027"],
    sentry: ["config/sentry_2027"],
    infantry: ["config/infantry_2027"]
};

const ALL_CONFIG_DIRS = ["config/infantry_2027", "config/sentry_2027", "config/heavy_2027"];

// Numeric macro definition: #define NAME <number> or #define NAME (<number>) with optional f/F/u/U suffix
const DEFINE_NUM_RE =
    /^(\s*#\s*define\s+)([A-Za-z_][A-Za-z0-9_]*)(\s+)(\(?)([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)([fFuUlL]*)(\)?)(\s*(?:\/\/.*|\/\*[\s\S]*?\*\/)?)$/;

function tokenize(name) {
    return String(name || "")
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((tok) => tok && tok !== "motor" && tok !== "controller" && tok !== "cmd" && tok !== "fb" && tok !== "recv");
}

function scoreMacroMatch(symbolName, macroName) {
    const normSym = String(symbolName || "")
        .replace(/[^A-Za-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .toUpperCase();
    const normMac = String(macroName || "").toUpperCase();
    if (!normSym || !normMac) return 0;
    if (normSym === normMac) return 100;
    if (normMac.endsWith(`_${normSym}`) || normSym.endsWith(`_${normMac}`)) return 80;

    const symTokens = tokenize(symbolName);
    const macTokens = tokenize(macroName);
    if (!symTokens.length || !macTokens.length) return 0;
    const macSet = new Set(macTokens);
    let hits = 0;
    for (const tok of symTokens) {
        if (macSet.has(tok)) hits += 1;
    }
    if (hits === 0) return 0;
    if (hits === symTokens.length) return 70 + Math.min(20, hits * 5);
    const ratio = hits / Math.max(symTokens.length, macTokens.length);
    return hits >= 2 && ratio >= 0.4 ? Math.round(ratio * 60) : 0;
}

function formatNumericReplacement(newValue, oldValue, oldSuffix) {
    const num = Number(newValue);
    if (!Number.isFinite(num)) throw new Error(`Invalid numeric value: ${newValue}`);
    const hasFloatSuffix = /f/i.test(oldSuffix || "");
    const wasFloat = hasFloatSuffix || oldValue.includes(".") || /[eE]/.test(oldValue);
    let text;
    if (wasFloat) {
        text = Number.isInteger(num) ? `${num}.0` : String(Number(num.toPrecision(7)));
    } else {
        text = String(Math.round(num));
    }
    return `${text}${oldSuffix || ""}`;
}

async function listConfigHeaders(workspaceRoot, presetId = "") {
    if (!workspaceRoot) return [];
    const dirs = PRESET_CONFIG_DIRS[presetId] || ALL_CONFIG_DIRS;
    const files = [];
    for (const relDir of dirs) {
        const absDir = path.join(workspaceRoot, relDir);
        let entries;
        try {
            entries = await fs.readdir(absDir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.isFile() && entry.name.endsWith(".h")) {
                files.push({
                    absPath: path.join(absDir, entry.name),
                    relPath: `${relDir}/${entry.name}`
                });
            }
        }
    }
    return files;
}

/**
 * Find candidate `#define` numeric macros in `config/<robot>_2027/*.h` matching a live variable.
 */
async function findConfigMacroCandidates({ workspaceRoot, presetId = "", symbolName, value, maxResults = 15 }) {
    const headers = await listConfigHeaders(workspaceRoot, presetId);
    const candidates = [];
    for (const hdr of headers) {
        const content = await fs.readFile(hdr.absPath, "utf8");
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
            const m = lines[i].match(DEFINE_NUM_RE);
            if (!m) continue;
            const macro = m[2];
            const score = scoreMacroMatch(symbolName, macro);
            if (score <= 0) continue;
            const oldNum = m[5];
            const suffix = m[6] || "";
            const formatted = formatNumericReplacement(value, oldNum, suffix);
            candidates.push({
                score,
                absPath: hdr.absPath,
                relPath: hdr.relPath,
                line: i + 1,
                macro,
                oldValue: `${oldNum}${suffix}`,
                newValue: formatted,
                oldLine: lines[i],
                newLine: `${m[1]}${m[2]}${m[3]}${m[4]}${formatted}${m[7]}${m[8]}`
            });
        }
    }
    candidates.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath) || a.line - b.line);
    return candidates.slice(0, maxResults);
}

/**
 * Apply a single confirmed macro update in-place, preserving line endings and surrounding comments.
 */
async function applyConfigMacroUpdate(candidate) {
    const content = await fs.readFile(candidate.absPath, "utf8");
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const lines = content.split(/\r?\n/);
    const idx = candidate.line - 1;
    if (idx < 0 || idx >= lines.length || lines[idx] !== candidate.oldLine) {
        throw new Error(`Target line changed before write-back (${candidate.relPath}:${candidate.line})`);
    }
    lines[idx] = candidate.newLine;
    await fs.writeFile(candidate.absPath, lines.join(eol), "utf8");
    return { relPath: candidate.relPath, line: candidate.line, macro: candidate.macro, newValue: candidate.newValue };
}

module.exports = {
    scoreMacroMatch,
    formatNumericReplacement,
    findConfigMacroCandidates,
    applyConfigMacroUpdate
};
