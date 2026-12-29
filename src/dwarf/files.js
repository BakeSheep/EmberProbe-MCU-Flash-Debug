"use strict";
const { fileStamp } = require("../fileStamp");

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function readCompanion(unit, elfPath, remainingBytes) {
    const name = unit.dwoName;
    if (typeof name !== "string" || !name || /[\x00-\x1f]/.test(name) || !/\.dwo$/i.test(name))
        throw new Error("Invalid split DWARF companion filename");
    const root = path.dirname(path.resolve(elfPath));
    const candidates = [path.resolve(root, name)];
    // A selected ELF may contain hostile DW_AT_dwo_name text. Follow only paths
    // beneath the ELF directory; never let debug metadata read an arbitrary file.
    const safe = (candidate) => {
        const relative = path.relative(root, candidate);
        return (
            relative === "" ||
            (relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
        );
    };
    if (!safe(candidates[0])) throw new Error("Split DWARF companion path escapes the ELF directory");
    if (typeof unit.compDir === "string" && unit.compDir && !/[\x00-\x1f]/.test(unit.compDir)) {
        const compiled = path.resolve(root, unit.compDir, name);
        if (safe(compiled)) candidates.push(compiled);
    }
    candidates.push(path.resolve(root, path.basename(name)));
    for (const candidate of new Set(candidates)) {
        const before = fs.statSync(candidate, { throwIfNoEntry: false });
        if (!before) continue;
        const stamp = fileStamp(before);
        try {
            const resolved = fs.realpathSync(candidate);
            if (!safe(resolved)) throw new Error("Split DWARF companion path escapes the ELF directory");
            if (!before.isFile() || before.size > remainingBytes)
                throw Object.assign(new Error("Split DWARF companion exceeds its shared file budget"), {
                    code: "DWARF_BUDGET_EXCEEDED"
                });
            const buffer = fs.readFileSync(resolved);
            if (stamp !== fileStamp(fs.statSync(candidate)))
                throw new Error("Split DWARF companion changed while reading");
            return {
                path: resolved,
                buffer,
                identity: {
                    path: resolved,
                    candidate,
                    stamp,
                    size: before.size,
                    mtimeMs: before.mtimeMs,
                    sha256: crypto.createHash("sha256").update(buffer).digest("hex")
                }
            };
        } catch (error) {
            // Retain the pre-read identity: a replacement invalidates partial layouts on the
            // next load, while an unchanged unreadable companion cannot trigger a reload loop.
            throw Object.assign(error, { paths: [{ path: candidate, stamp }] });
        }
    }
    throw Object.assign(new Error("Matching split DWARF companion is missing: " + name), {
        paths: candidates.map((candidate) => ({ path: candidate, size: null, mtimeMs: null }))
    });
}

function companionsUnchanged(companions, filesystem = fs) {
    return (companions || []).every((entry) => {
        try {
            // Follow the original lookup again in case a build-directory link was switched.
            const stat = filesystem.statSync(entry.candidate || entry.path, { throwIfNoEntry: false });
            return stat ? fileStamp(stat) === entry.stamp : entry.size === null;
        } catch {
            return false;
        }
    });
}

module.exports = { readCompanion, companionsUnchanged };
