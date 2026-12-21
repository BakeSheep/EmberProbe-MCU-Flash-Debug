"use strict";

const fs = require("fs");
const path = require("path");
const { leavesDirectory, normalizeFileIdentity } = require("../fileIdentity");

const MAX_URL_LENGTH = 2048;
const MAX_SOURCE_PATH_LENGTH = 512;
const MAX_LINE = 10000000;
const MAX_COLUMN = 100000;
const MAX_PREFIX_STRIPS = 16;
const MAX_FIND_FILES = 10;

function workspaceRoots(vscode) {
    const folders = vscode?.workspace?.workspaceFolders;
    if (!Array.isArray(folders)) return [];
    const roots = [];
    for (const folder of folders) {
        const fsPath = folder?.uri?.fsPath;
        if (!fsPath) continue;
        try {
            roots.push({
                raw: path.resolve(fsPath),
                real: fs.realpathSync(path.resolve(fsPath))
            });
        } catch {
            /* Ignore inaccessible workspace folders. */
        }
    }
    return roots;
}

function insideWorkspaceFile(roots, candidate) {
    if (!candidate) return null;
    let resolved;
    try {
        resolved = fs.realpathSync(candidate);
        if (!fs.statSync(resolved).isFile()) return null;
    } catch {
        return null;
    }
    for (const root of roots) {
        const relative = path.relative(root.real, resolved);
        if (relative && !leavesDirectory(relative)) return resolved;
    }
    return null;
}

function uniqueRealPaths(paths) {
    const seen = new Set();
    const out = [];
    for (const file of paths) {
        const key = normalizeFileIdentity(file);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(file);
    }
    return out;
}

function resolveSuffixes(roots, segments) {
    const found = [];
    const maxStrip = Math.min(MAX_PREFIX_STRIPS, Math.max(0, segments.length - 1));
    for (let strip = 1; strip <= maxStrip; strip++) {
        const suffix = segments.slice(strip);
        if (!suffix.length || suffix.some((part) => !part || part === "." || part === "..")) continue;
        for (const root of roots) {
            const hit = insideWorkspaceFile(roots, path.resolve(root.real, ...suffix));
            if (hit) found.push(hit);
        }
        if (found.length) return uniqueRealPaths(found);
    }
    return [];
}

async function resolveSourceFiles(vscode, rawPath) {
    if (typeof rawPath !== "string") return [];
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.length > MAX_SOURCE_PATH_LENGTH || trimmed.includes("\0")) return [];
    const roots = workspaceRoots(vscode);
    if (!roots.length) return [];

    const normalized = trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (!normalized) return [];
    const isAbsolute = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/");

    if (isAbsolute) {
        const direct = insideWorkspaceFile(roots, trimmed);
        if (direct) return [direct];
        const segments = normalized
            .replace(/^[A-Za-z]:\//, "")
            .replace(/^\/+/, "")
            .split("/")
            .filter(Boolean);
        return resolveSuffixes(roots, segments);
    }

    const directHits = [];
    for (const root of roots) {
        const hit = insideWorkspaceFile(roots, path.resolve(root.real, normalized));
        if (hit) directHits.push(hit);
    }
    if (directHits.length) return uniqueRealPaths(directHits);

    if (normalized.includes("/")) {
        const segments = normalized.split("/").filter(Boolean);
        // Handle build-directory relative paths such as "../Core/Src/main.c" while keeping strict workspace bounds.
        let stripped = segments;
        for (let count = 0; count < MAX_PREFIX_STRIPS && stripped[0] === ".."; count++) {
            stripped = stripped.slice(1);
            if (!stripped.length || stripped[0] === "..") continue;
            const hits = [];
            for (const root of roots) {
                const hit = insideWorkspaceFile(roots, path.resolve(root.real, ...stripped));
                if (hit) hits.push(hit);
            }
            if (hits.length) return uniqueRealPaths(hits);
        }
        return resolveSuffixes(roots, segments);
    }

    if (normalized === "." || normalized === ".." || /[*?[\]{}]/.test(normalized)) return [];
    if (typeof vscode?.workspace?.findFiles !== "function") return [];
    const uris = await vscode.workspace.findFiles(`**/${normalized}`, "**/node_modules/**", MAX_FIND_FILES);
    const hits = [];
    for (const uri of uris || []) {
        const hit = insideWorkspaceFile(roots, uri?.fsPath);
        if (hit) hits.push(hit);
    }
    return uniqueRealPaths(hits);
}

function validateExternalUrl(rawUrl) {
    if (typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        return parsed.toString();
    } catch {
        return null;
    }
}

async function openExternalLink(vscode, rawUrl) {
    const safeUrl = validateExternalUrl(rawUrl);
    if (!safeUrl || typeof vscode?.env?.openExternal !== "function" || typeof vscode?.Uri?.parse !== "function")
        return false;
    await vscode.env.openExternal(vscode.Uri.parse(safeUrl));
    return true;
}

function relativeLabel(roots, file) {
    for (const root of roots) {
        const rel = path.relative(root.real, file);
        if (rel && !leavesDirectory(rel)) return rel.replace(/\\/g, "/");
    }
    return file;
}

/**
 * @param {any} vscode
 * @param {any} request
 * @param {{ t?: (key: string, params?: any) => string }} [options]
 */
async function openSourceLink(vscode, request, { t = undefined } = {}) {
    if (!request || typeof request !== "object") return false;
    const line = request.line;
    const column = request.column === undefined ? 1 : request.column;
    if (
        !Number.isSafeInteger(line) ||
        line < 1 ||
        line > MAX_LINE ||
        !Number.isSafeInteger(column) ||
        column < 1 ||
        column > MAX_COLUMN
    )
        return false;

    const matches = await resolveSourceFiles(vscode, request.path);
    if (!matches.length) return false;

    let target = matches[0];
    if (matches.length > 1) {
        if (typeof vscode?.window?.showQuickPick !== "function") return false;
        const roots = workspaceRoots(vscode);
        const picked = await vscode.window.showQuickPick(
            matches.map((file) => ({
                label: path.basename(file),
                description: relativeLabel(roots, file),
                file
            })),
            {
                placeHolder: typeof t === "function" ? t("rtt.link.pickFile") : "Select file to open"
            }
        );
        if (!picked?.file) return false;
        target = picked.file;
    }

    if (
        typeof vscode?.workspace?.openTextDocument !== "function" ||
        typeof vscode?.window?.showTextDocument !== "function" ||
        typeof vscode?.Uri?.file !== "function"
    )
        return false;

    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    const position =
        typeof vscode.Position === "function"
            ? new vscode.Position(line - 1, column - 1)
            : { line: line - 1, character: column - 1 };
    const selection =
        typeof vscode.Range === "function" ? new vscode.Range(position, position) : { start: position, end: position };
    await vscode.window.showTextDocument(document, { selection, preserveFocus: false });
    return true;
}

module.exports = {
    MAX_COLUMN,
    MAX_LINE,
    MAX_SOURCE_PATH_LENGTH,
    MAX_URL_LENGTH,
    openExternalLink,
    openSourceLink,
    resolveSourceFiles,
    validateExternalUrl
};
