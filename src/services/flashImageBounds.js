"use strict";

const fs = require("fs");
const { readElf32Header, isSupportedElf32Machine, EM_ARM } = require("../elfFormat");
const { MAX_ELF_BYTES } = require("../elfFile");
const { OP, invoke } = require("../elfWasm");

const ADDRESS_LIMIT = 0x100000000;
const MAX_HEADERS = 4096;

function imageSize(file) {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_ELF_BYTES) throw new Error("Expected a regular image of at most 64 MiB");
    return stat.size;
}

/** @param {number | string} [offset] */
function offsetValue(offset = "0") {
    const text = String(offset || "0");
    return Number(text.startsWith("-") ? -BigInt(text.slice(1)) : BigInt(text));
}

function relocate(start, length, offset) {
    const base = start + offset;
    if (!Number.isSafeInteger(base) || base < 0 || base + length > ADDRESS_LIMIT)
        throw new Error("Load image relocation exceeds the 32-bit address range");
    return [base, base + length];
}

function readAt(fd, buffer, at, label) {
    const count = Buffer.isBuffer(fd)
        ? fd.copy(buffer, 0, at, at + buffer.length)
        : fs.readSync(fd, buffer, 0, buffer.length, at);
    if (count !== buffer.length) throw new Error(`Truncated ${label}`);
    return buffer;
}

function assertExecutableStamp(current, expected) {
    if (expected && (current.size !== expected.size || current.mtimeMs !== expected.mtimeMs))
        throw new Error("The ELF changed after GDB opened it. Restart debugging with the current ELF");
}

function inspectExecutableHeader(file, expected = undefined) {
    const fd = fs.openSync(file, "r");
    try {
        const before = fs.fstatSync(fd);
        assertExecutableStamp(before, expected);
        if (!before.isFile()) throw new Error("Expected a regular executable file");
        const header = readAt(fd, Buffer.alloc(Math.min(20, before.size)), 0, "executable header");
        assertExecutableStamp(fs.fstatSync(fd), before);
        const magic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
        const isElf = header.subarray(0, 4).equals(magic.subarray(0, header.length));
        if (isElf && header.length < 20) throw new Error("Truncated ELF header");
        const machine = isElf ? header.readUInt16LE(18) : 0;
        const supportedElf32 = isElf && header[4] === 1 && header[5] === 1 && isSupportedElf32Machine(machine);
        return { supportedElf32, armElf32: supportedElf32, machine, size: before.size, mtimeMs: before.mtimeMs };
    } finally {
        fs.closeSync(fd);
    }
}

function hasNonZeroRange(fd, start, end) {
    const chunk = Buffer.alloc(Math.min(65536, Math.max(1, end - start)));
    for (let cursor = start; cursor < end;) {
        const length = Math.min(chunk.length, end - cursor);
        readAt(fd, chunk.subarray(0, length), cursor, "ELF load segment payload");
        for (let index = 0; index < length; index++) if (chunk[index] !== 0) return true;
        cursor += length;
    }
    return false;
}

// Keep the original stride for file bounds and reads, but send only the fixed ELF32 fields.
// This caps both tables together at 4096 * (32 + 40) bytes even for large padded executables.
function readHeaderTable(fd, start, count, stride, width, label) {
    const table = Buffer.alloc(count * width);
    if (!count) return table;
    if (stride === width) return readAt(fd, table, start, label);
    for (let i = 0; i < count; i++) {
        readAt(fd, table.subarray(i * width, (i + 1) * width), start + i * stride, label);
    }
    return table;
}

function inspectElfTables(fd, size, offset, mode) {
    const headerBuf = readAt(fd, Buffer.alloc(52), 0, "ELF load image");
    const header = readElf32Header(headerBuf);
    if (!isSupportedElf32Machine(header.machine)) throw new Error("ELF load image must target ARM, RISC-V, or Xtensa");
    if (header.phnum > MAX_HEADERS || header.phentsize < 32 || header.phoff + header.phnum * header.phentsize > size)
        throw new Error("Invalid ELF load segment table");
    const phdrBuf = readHeaderTable(fd, header.phoff, header.phnum, header.phentsize, 32, "ELF load segment");
    headerBuf.writeUInt16LE(32, 42);

    let shdrBuf = Buffer.alloc(0);
    let hasShdr = false;
    if (mode === "gdb" && (header.shoff || header.shnum)) {
        if (
            !header.shoff ||
            !header.shnum ||
            header.shnum > MAX_HEADERS ||
            header.shentsize < 40 ||
            header.shoff + header.shnum * header.shentsize > size
        )
            throw new Error("Invalid ELF load section table");
        shdrBuf = readHeaderTable(fd, header.shoff, header.shnum, header.shentsize, 40, "ELF load section");
        headerBuf.writeUInt16LE(40, 46);
        hasShdr = true;
    }

    const packed = Buffer.concat([headerBuf, phdrBuf, shdrBuf]);
    return invoke(
        OP.ELF_LOAD_TABLES,
        {
            headerLen: headerBuf.length,
            phdrLen: phdrBuf.length,
            shdrLen: shdrBuf.length,
            hasShdr,
            fileSize: size,
            offset,
            mode
        },
        packed
    );
}

// Plan both GDB's section-based download and a complete image for scatter-loading payloads.
/** @param {number | string} [offset] */
function elfLoadPlan(file, offset = 0, expected = undefined) {
    const displacement = offsetValue(offset);
    const fd = fs.openSync(file, "r");
    try {
        const before = fs.fstatSync(fd);
        if (!before.isFile()) throw new Error("Expected a regular ELF load image");
        assertExecutableStamp(before, expected);
        const plan = inspectElfTables(fd, before.size, displacement, "gdb");
        const needsSegmentElf =
            plan.hasFileBackedLoad &&
            (!plan.hasMappedSection || plan.uncoveredGaps.some(([start, end]) => hasNonZeroRange(fd, start, end)));
        if (needsSegmentElf && plan.unsupportedStandalone)
            throw new Error("Cannot materialize an ELF with a special section outside its load segments");
        assertExecutableStamp(fs.fstatSync(fd), before);
        return {
            machine: plan.machine,
            entry: plan.entry,
            flags: plan.flags,
            segments: plan.segments,
            sectionRanges: plan.sectionRanges,
            needsSegmentElf
        };
    } finally {
        fs.closeSync(fd);
    }
}

// Expose each planned payload as a PROGBITS section at its original load address for GDB download and verification.
function writeSegmentElf(sourceFile, targetFile, plan) {
    const segments = plan?.segments || [];
    const packed = invoke(OP.BUILD_SEGMENT_ELF, {
        machine: plan?.machine || EM_ARM,
        entry: (plan?.entry || 0) >>> 0,
        flags: (plan?.flags || 0) >>> 0,
        segments: segments.map((seg) => ({
            fileOffset: Number(seg.fileOffset) || 0,
            loadAddr: (Number(seg.loadAddr) || 0) >>> 0,
            size: Number(seg.size) || 0,
            flags: (Number(seg.flags) || 0) >>> 0
        }))
    });

    let cursor = 0;
    const prefixLen = packed.readUInt32LE(cursor);
    cursor += 4;
    const prefix = packed.subarray(cursor, cursor + prefixLen);
    cursor += prefixLen;
    const suffixLen = packed.readUInt32LE(cursor);
    cursor += 4;
    const suffix = packed.subarray(cursor, cursor + suffixLen);
    cursor += suffixLen;
    const padLen = packed.readUInt32LE(cursor);
    cursor += 4;
    const paddings = packed.subarray(cursor, cursor + padLen);

    const src = Buffer.isBuffer(sourceFile) ? sourceFile : fs.openSync(sourceFile, "r");
    let dst;
    try {
        dst = fs.openSync(targetFile, "wx", 0o600);
        const writeAll = (buffer) => {
            let written = 0;
            while (written < buffer.length) {
                written += fs.writeSync(dst, buffer, written, buffer.length - written);
            }
        };
        writeAll(prefix);
        const chunk = Buffer.alloc(65536);
        const zeros = Buffer.alloc(4);
        for (let index = 0; index < segments.length; index++) {
            const seg = segments[index];
            for (let offset = 0; offset < seg.size;) {
                const length = Math.min(chunk.length, seg.size - offset);
                readAt(src, chunk.subarray(0, length), seg.fileOffset + offset, "ELF load segment payload");
                writeAll(chunk.subarray(0, length));
                offset += length;
            }
            const padding = paddings[index] || 0;
            if (padding) writeAll(zeros.subarray(0, padding));
        }
        writeAll(suffix);
    } finally {
        if (dst !== undefined) fs.closeSync(dst);
        if (!Buffer.isBuffer(src)) fs.closeSync(src);
    }
}

function elfLoadPlanRanges(plan) {
    // Use the ranges of the image GDB will actually load.
    return plan.needsSegmentElf ? plan.segments.map((seg) => seg.range) : plan.sectionRanges;
}

function elfRanges(file, size, offset, mode) {
    if (mode === "gdb") {
        return elfLoadPlanRanges(elfLoadPlan(file, offset));
    }
    const fd = fs.openSync(file, "r");
    try {
        const plan = inspectElfTables(fd, size, offset, mode);
        return plan.segments.map((seg) => seg.range);
    } finally {
        fs.closeSync(fd);
    }
}

function hexRanges(source, offset, collect = true) {
    const bytes = Buffer.isBuffer(source) ? source : fs.readFileSync(source);
    return invoke(OP.HEX_RANGES, { offset, collect }, bytes);
}

function rangesFor(source, size, { format = "elf", offset = undefined, address = undefined }, forGdb) {
    if (format === "bin") return size ? [relocate(offsetValue(address), size, 0)] : [];
    const displacement = offsetValue(offset);
    if (format === "hex") return hexRanges(source, displacement);
    if (Buffer.isBuffer(source))
        return inspectElfTables(source, size, displacement, "openocd").segments.map((seg) => seg.range);
    return elfRanges(source, size, displacement, forGdb ? "gdb" : "openocd");
}

// Parse the same bounded bytes the offline planner hashes, even during a concurrent build.
function imageBufferRanges(bytes, spec) {
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_ELF_BYTES) throw new Error("Invalid image buffer");
    return rangesFor(bytes, bytes.length, spec, false);
}

// Native programming uses physical PT_LOAD addresses, without virtual address fallback.
function physicalElfSegments(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_ELF_BYTES) throw new Error("Invalid image buffer");
    const physical = inspectElfTables(bytes, bytes.length, 0, "validate");
    // The section-aware plan adds file-backed allocated sections outside PT_LOAD.
    // Repacking such an input would hide the native helper's unmapped-section rejection.
    const mapped = inspectElfTables(bytes, bytes.length, 0, "gdb");
    if (mapped.segments.length !== physical.segments.length) throw new Error("ELF has unmapped load sections");
    return physical;
}

function imageRanges(image, forGdb = false) {
    return rangesFor(image.file, imageSize(image.file), image, forGdb);
}

function validateLoadImage({ file, format = undefined, offset = undefined }) {
    const displacement = offsetValue(offset);
    if (format === "elf") elfRanges(file, fs.statSync(file).size, displacement, "validate");
    else if (format === "hex") {
        if (fs.statSync(file).size > MAX_ELF_BYTES) throw new Error("HEX validation file budget exceeded (64 MiB)");
        hexRanges(file, displacement, false);
    }
}

module.exports = {
    imageBufferRanges,
    physicalElfSegments,
    imageRanges,
    validateLoadImage,
    assertExecutableStamp,
    inspectExecutableHeader,
    elfLoadPlan,
    elfLoadPlanRanges,
    writeSegmentElf
};
