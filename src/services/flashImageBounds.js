"use strict";

const fs = require("fs");
const { readElf32Header } = require("../elfFormat");
const { MAX_ELF_BYTES } = require("../../skills/_emberprobe/elf-file");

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
        throw new Error("Load image relocation exceeds the ARM32 address range");
    return [base, base + length];
}

function readAt(fd, buffer, at, label) {
    if (fs.readSync(fd, buffer, 0, buffer.length, at) !== buffer.length) throw new Error(`Truncated ${label}`);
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
        const armElf32 = isElf && header[4] === 1 && header[5] === 1 && header.readUInt16LE(18) === 0x28;
        return { armElf32, size: before.size, mtimeMs: before.mtimeMs };
    } finally {
        fs.closeSync(fd);
    }
}

function checkSegmentPayloadBudget(segments) {
    // Overlapping file ranges are read and emitted once for each segment that refers to them.
    if (segments.reduce((size, segment) => size + segment.size, 0) > MAX_ELF_BYTES)
        throw new Error("ELF load segment payload exceeds the 64 MiB limit");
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

function hasUncoveredPayload(fd, load, covered) {
    const sorted = covered.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cursor = load.start;
    const limit = load.start + load.bytes;
    for (const [start, end] of sorted) {
        if (start > cursor && hasNonZeroRange(fd, cursor, Math.min(start, limit))) return true;
        if (end > cursor) cursor = Math.min(end, limit);
        if (cursor >= limit) break;
    }
    return cursor < limit && hasNonZeroRange(fd, cursor, limit);
}

function inspectElfLoad(fd, size, offset, mode) {
    const headerBuf = readAt(fd, Buffer.alloc(52), 0, "ELF load image");
    const header = readElf32Header(headerBuf);
    if (header.machine !== 0x28) throw new Error("ELF load image must target ARM");
    if (header.phnum > MAX_HEADERS || header.phentsize < 32 || header.phoff + header.phnum * header.phentsize > size)
        throw new Error("Invalid ELF load segment table");
    const segment = Buffer.alloc(32);
    const loads = [];
    let allPhysicalAddressesZero = true;
    for (let index = 0; index < header.phnum; index++) {
        readAt(fd, segment, header.phoff + index * header.phentsize, "ELF load segment");
        if (segment.readUInt32LE(0) !== 1) continue;
        const start = segment.readUInt32LE(4);
        const virtual = segment.readUInt32LE(8);
        const physical = segment.readUInt32LE(12);
        const bytes = segment.readUInt32LE(16);
        const memory = segment.readUInt32LE(20);
        const flags = segment.readUInt32LE(24);
        if (memory && physical) allPhysicalAddressesZero = false;
        if (start + bytes > size || (mode !== "validate" && (bytes > memory || virtual + memory > ADDRESS_LIMIT)))
            throw new Error("ELF load segment exceeds the file or memory range");
        loads.push({ start, virtual, physical, bytes, memory, flags });
    }
    // Match OpenOCD's ELF address selection for tools that zero out all p_paddr fields.
    const useVirtual =
        mode !== "validate" && allPhysicalAddressesZero && loads.filter((load) => load.memory).length > 1;
    const loadAddress = (load) => (useVirtual ? load.virtual : load.physical);
    const segments = loads
        .filter((load) => load.bytes)
        .map((load) => {
            const addr = loadAddress(load);
            const range = relocate(addr, load.bytes, offset);
            return { fileOffset: load.start, loadAddr: addr, size: load.bytes, flags: load.flags, range };
        });
    return {
        header,
        entry: headerBuf.readUInt32LE(24),
        flags: headerBuf.readUInt32LE(36),
        loads,
        loadAddress,
        segments
    };
}

// Inspects an ARM ELF32 file and reports its PT_LOAD segments plus whether GDB's section-based
// loader would omit non-zero PT_LOAD payload (for example Keil AC6 scatter-loading init tables
// placed after ER_IROM1 inside PT_LOAD).
/** @param {number | string} [offset] */
function elfLoadPlan(file, offset = 0, expected = undefined) {
    const displacement = offsetValue(offset);
    const fd = fs.openSync(file, "r");
    try {
        const before = fs.fstatSync(fd);
        if (!before.isFile()) throw new Error("Expected a regular ELF load image");
        assertExecutableStamp(before, expected);
        const size = before.size;
        const info = inspectElfLoad(fd, size, displacement, "openocd");
        const { header, loads, loadAddress, segments } = info;
        checkSegmentPayloadBudget(segments);
        const coveredByLoad = new Map(loads.map((load) => [load, []]));
        const sectionRanges = [];
        let unmappedSection = false;
        if (header.shoff && header.shnum) {
            if (
                header.shnum > MAX_HEADERS ||
                header.shentsize < 40 ||
                header.shoff + header.shnum * header.shentsize > size
            )
                throw new Error("Invalid ELF load section table");
            const section = Buffer.alloc(40);
            for (let index = 0; index < header.shnum; index++) {
                readAt(fd, section, header.shoff + index * header.shentsize, "ELF load section");
                const bytes = section.readUInt32LE(20);
                if (!bytes || !(section.readUInt32LE(8) & 2) || section.readUInt32LE(4) === 8) continue;
                const virtual = section.readUInt32LE(12);
                const start = section.readUInt32LE(16);
                const matches = [];
                const addresses = new Set();
                for (const load of loads) {
                    const delta = virtual - load.virtual;
                    if (delta >= 0 && start === load.start + delta && delta + bytes <= load.bytes) {
                        matches.push(load);
                        addresses.add(loadAddress(load) + delta);
                    }
                }
                if (addresses.size > 1) {
                    throw new Error("ELF section has no unambiguous load address");
                }
                if (addresses.size === 0) {
                    unmappedSection = true;
                } else {
                    const lma = [...addresses][0];
                    sectionRanges.push(relocate(lma, bytes, displacement));
                    for (const load of matches) coveredByLoad.get(load).push([start, start + bytes]);
                }
            }
        }
        const needsSegmentElf =
            segments.length > 0 &&
            (unmappedSection ||
                !sectionRanges.length ||
                loads.some((load) => load.bytes > 0 && hasUncoveredPayload(fd, load, coveredByLoad.get(load))));
        assertExecutableStamp(fs.fstatSync(fd), before);
        return {
            machine: header.machine,
            entry: info.entry,
            flags: info.flags,
            segments,
            sectionRanges,
            needsSegmentElf
        };
    } finally {
        fs.closeSync(fd);
    }
}

// Writes a minimal ARM ELF32 whose allocated PROGBITS sections cover every PT_LOAD segment 1:1
// at its physical load address, so GDB's -target-download / load / compare-sections write and
// verify the complete PT_LOAD payload in a single Flash transaction while keeping symbols on the
// original ELF.
function writeSegmentElf(sourceFile, targetFile, plan) {
    const segments = plan?.segments || [];
    if (!segments.length) throw new Error("ELF has no loadable segments");
    if (segments.length > MAX_HEADERS) throw new Error("Invalid ELF load segment table");
    checkSegmentPayloadBudget(segments);
    const phoff = 52;
    const phentsize = 32;
    const shentsize = 40;
    const names = ["", ...segments.map((_, index) => `.ep_load_${index}`), ".shstrtab"];
    const nameOffsets = [];
    const shstrChunks = [];
    let shstrPos = 0;
    for (const name of names) {
        nameOffsets.push(shstrPos);
        const encoded = Buffer.from(`${name}\0`, "ascii");
        shstrChunks.push(encoded);
        shstrPos += encoded.length;
    }
    const shstrtab = Buffer.concat(shstrChunks);
    const pad4 = (value) => (4 - (value % 4)) % 4;
    let cursor = phoff + segments.length * phentsize;
    const placed = segments.map((seg) => {
        const outOffset = cursor;
        cursor += seg.size + pad4(seg.size);
        return { ...seg, outOffset };
    });
    const shstrOffset = cursor;
    cursor += shstrtab.length + pad4(shstrtab.length);
    const shoff = cursor;
    if (shoff + (placed.length + 2) * shentsize > MAX_ELF_BYTES)
        throw new Error("Temporary ELF exceeds the 64 MiB limit");

    const header = Buffer.alloc(52);
    header.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    header.writeUInt16LE(2, 16); // ET_EXEC
    header.writeUInt16LE(plan.machine || 0x28, 18);
    header.writeUInt32LE(1, 20);
    header.writeUInt32LE((plan.entry || 0) >>> 0, 24);
    header.writeUInt32LE(phoff, 28);
    header.writeUInt32LE(shoff, 32);
    header.writeUInt32LE((plan.flags || 0) >>> 0, 36);
    header.writeUInt16LE(52, 40);
    header.writeUInt16LE(phentsize, 42);
    header.writeUInt16LE(placed.length, 44);
    header.writeUInt16LE(shentsize, 46);
    header.writeUInt16LE(placed.length + 2, 48);
    header.writeUInt16LE(placed.length + 1, 50);

    const phTable = Buffer.alloc(placed.length * phentsize);
    const shTable = Buffer.alloc((placed.length + 2) * shentsize);
    for (let index = 0; index < placed.length; index++) {
        const seg = placed[index];
        const phOff = index * phentsize;
        const pFlags = seg.flags || 7;
        const align = seg.loadAddr % 4 === 0 ? 4 : 1;
        phTable.writeUInt32LE(1, phOff + 0); // PT_LOAD
        phTable.writeUInt32LE(seg.outOffset, phOff + 4);
        phTable.writeUInt32LE(seg.loadAddr >>> 0, phOff + 8);
        phTable.writeUInt32LE(seg.loadAddr >>> 0, phOff + 12);
        phTable.writeUInt32LE(seg.size, phOff + 16);
        phTable.writeUInt32LE(seg.size, phOff + 20);
        phTable.writeUInt32LE(pFlags, phOff + 24);
        phTable.writeUInt32LE(align, phOff + 28);

        const shOff = (index + 1) * shentsize;
        const shFlags = 2 | (pFlags & 2 ? 1 : 0) | (pFlags & 1 ? 4 : 0);
        shTable.writeUInt32LE(nameOffsets[index + 1], shOff + 0);
        shTable.writeUInt32LE(1, shOff + 4); // SHT_PROGBITS
        shTable.writeUInt32LE(shFlags, shOff + 8);
        shTable.writeUInt32LE(seg.loadAddr >>> 0, shOff + 12);
        shTable.writeUInt32LE(seg.outOffset, shOff + 16);
        shTable.writeUInt32LE(seg.size, shOff + 20);
        shTable.writeUInt32LE(align, shOff + 32);
    }
    const shstrShOff = (placed.length + 1) * shentsize;
    shTable.writeUInt32LE(nameOffsets[placed.length + 1], shstrShOff + 0);
    shTable.writeUInt32LE(3, shstrShOff + 4); // SHT_STRTAB
    shTable.writeUInt32LE(shstrOffset, shstrShOff + 16);
    shTable.writeUInt32LE(shstrtab.length, shstrShOff + 20);
    shTable.writeUInt32LE(1, shstrShOff + 32);

    const src = fs.openSync(sourceFile, "r");
    let dst;
    try {
        dst = fs.openSync(targetFile, "wx", 0o600);
        const writeAll = (buffer) => {
            let written = 0;
            while (written < buffer.length) {
                written += fs.writeSync(dst, buffer, written, buffer.length - written);
            }
        };
        writeAll(header);
        writeAll(phTable);
        const chunk = Buffer.alloc(65536);
        const zeros = Buffer.alloc(4);
        for (const seg of placed) {
            for (let offset = 0; offset < seg.size;) {
                const length = Math.min(chunk.length, seg.size - offset);
                readAt(src, chunk.subarray(0, length), seg.fileOffset + offset, "ELF load segment payload");
                writeAll(chunk.subarray(0, length));
                offset += length;
            }
            const padding = pad4(seg.size);
            if (padding) writeAll(zeros.subarray(0, padding));
        }
        writeAll(shstrtab);
        const shstrPadding = pad4(shstrtab.length);
        if (shstrPadding) writeAll(zeros.subarray(0, shstrPadding));
        writeAll(shTable);
    } finally {
        if (dst !== undefined) fs.closeSync(dst);
        fs.closeSync(src);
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
        const { segments } = inspectElfLoad(fd, size, offset, mode);
        return segments.map((seg) => seg.range);
    } finally {
        fs.closeSync(fd);
    }
}

function hexRanges(file, offset, collect = true) {
    const ranges = [];
    let base = 0;
    let ended = false;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const text = line.trim();
        if (!text) continue;
        if (ended || !/^:[\da-f]+$/i.test(text) || text.length > 521 || text.length % 2 !== 1)
            throw new Error("Invalid Intel HEX record");
        const record = Buffer.from(text.slice(1), "hex");
        if (record.length < 5) throw new Error("Truncated Intel HEX record");
        const count = record[0];
        const address = record.readUInt16BE(1);
        const type = record[3];
        if (record.length !== count + 5 || record.reduce((sum, byte) => (sum + byte) % 256, 0))
            throw new Error("Invalid Intel HEX length or checksum");
        if (type === 0) {
            if (!count) continue;
            const range = relocate(base + address, count, offset);
            if (!collect) continue;
            const last = ranges.at(-1);
            if (last && last[1] === range[0]) last[1] = range[1];
            else ranges.push(range);
            if (ranges.length > MAX_HEADERS) throw new Error("Intel HEX load range budget exceeded");
        } else if (type === 1 && count === 0 && address === 0) ended = true;
        else if ((type === 2 || type === 4) && count === 2 && address === 0)
            base = record.readUInt16BE(4) * (type === 2 ? 16 : 65536);
        else if (!((type === 3 || type === 5) && count === 4 && address === 0))
            throw new Error("Unsupported Intel HEX record type or length");
    }
    if (!ended) throw new Error("Intel HEX end-of-file record is missing");
    return ranges;
}

function imageRanges({ file, format = "elf", offset = undefined, address = undefined }, forGdb = false) {
    const size = imageSize(file);
    if (format === "bin") return size ? [relocate(offsetValue(address), size, 0)] : [];
    const displacement = offsetValue(offset);
    return format === "hex"
        ? hexRanges(file, displacement)
        : elfRanges(file, size, displacement, forGdb ? "gdb" : "openocd");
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
    imageRanges,
    validateLoadImage,
    assertExecutableStamp,
    inspectExecutableHeader,
    elfLoadPlan,
    elfLoadPlanRanges,
    writeSegmentElf
};
