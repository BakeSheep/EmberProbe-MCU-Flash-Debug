"use strict";

const { OP, invoke } = require("../elfWasm");

const MAX_DWARF_SECTION_BYTES = 32 * 1024 * 1024;

function readULEB(buf, cur) {
    let result = 0,
        shift = 0,
        byte;
    do {
        if (cur.p >= buf.length || shift >= 56) throw new Error("Truncated or oversized LEB128 value");
        byte = buf[cur.p++];
        result += (byte & 0x7f) * Math.pow(2, shift);
        shift += 7;
    } while (byte & 0x80);
    return result;
}

function readSLEB(buf, cur) {
    let result = 0,
        shift = 0,
        byte;
    do {
        if (cur.p >= buf.length || shift >= 56) throw new Error("Truncated or oversized LEB128 value");
        byte = buf[cur.p++];
        result += (byte & 0x7f) * Math.pow(2, shift);
        shift += 7;
    } while (byte & 0x80);
    if (shift < 64 && byte & 0x40) result -= Math.pow(2, shift);
    return result;
}

function cstr(buf, off) {
    if (off < 0 || off >= buf.length) return "";
    let end = off;
    while (end < buf.length && buf[end] !== 0) end++;
    return buf.toString("utf8", off, end);
}

// Extracts and decompresses one debug section via the Rust `flate2`/`ruzstd` WASM backend.
function debugSectionData(buf, entry, name, sharedBudget = { decoded: 0, max: MAX_DWARF_SECTION_BYTES }) {
    const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const remaining = Math.max(0, (sharedBudget?.max ?? MAX_DWARF_SECTION_BYTES) - (sharedBudget?.decoded ?? 0));
    const offset = entry.offset >>> 0;
    const size = entry.size >>> 0;
    const flags = entry.flags >>> 0;
    const sectionName = String(name || "");
    const data = invoke(
        OP.DEBUG_SECTION_DATA,
        {
            offset,
            size,
            flags,
            name: sectionName,
            maxBytes: remaining
        },
        buffer
    );
    const isLegacyZlib =
        sectionName.startsWith(".zdebug_") &&
        size >= 12 &&
        offset + 4 <= buffer.length &&
        buffer.subarray(offset, offset + 4).toString("ascii") === "ZLIB";
    if (sharedBudget && ((flags & 0x800) !== 0 || isLegacyZlib)) {
        sharedBudget.decoded = (sharedBudget.decoded || 0) + data.length;
    }
    return data;
}

// Parses a DWARF abbreviation table via the Rust `gimli` bounded scanner.
function parseAbbrev(buf, off) {
    const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const entries = invoke(OP.PARSE_ABBREV, { offset: off >>> 0 }, buffer);
    return new Map(
        entries.map((entry) => [entry.code, { tag: entry.tag, hasChildren: entry.hasChildren, attrs: entry.attrs }])
    );
}

module.exports = { readULEB, readSLEB, cstr, debugSectionData, parseAbbrev };
