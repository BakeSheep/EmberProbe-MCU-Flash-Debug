"use strict";
// ELF32 (little-endian: ARM, 32-bit RISC-V, Xtensa) format layer backed by the Rust `object` WASM engine.

const { OP, invoke } = require("./elfWasm");

const EM_ARM = 0x28;
const EM_XTENSA = 0x5e;
const EM_RISCV = 0xf3;
const SUPPORTED_ELF32_MACHINES = Object.freeze(new Set([EM_ARM, EM_XTENSA, EM_RISCV]));

function isSupportedElf32Machine(machine) {
    return SUPPORTED_ELF32_MACHINES.has(machine);
}

// Validates and reads an ELF32 LE header; invalid files throw.
function readElf32Header(buf) {
    const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const header = invoke(OP.ELF_HEADER, null, buffer.subarray(0, 52));
    return {
        machine: header.machine,
        phoff: header.phoff,
        shoff: header.shoff,
        phentsize: header.phentsize,
        shentsize: header.shentsize,
        phnum: header.phnum,
        shnum: header.shnum,
        shstrndx: header.shstrndx
    };
}

// Reads every section header entry (names need shstrtab and are resolved on demand by readSectionNames).
function readSectionEntries(buf, header) {
    const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const shoff = header.shoff >>> 0;
    const shentsize = header.shentsize >>> 0;
    const shnum = header.shnum >>> 0;
    if (shoff === 0 || shnum === 0) {
        return invoke(OP.ELF_SECTIONS_RAW, { shoff, shentsize, shnum, tableOnly: true }, Buffer.alloc(0));
    }
    const tableEnd = shoff + shnum * shentsize;
    if (shentsize < 40 || !Number.isSafeInteger(tableEnd) || tableEnd > buffer.length) {
        return invoke(OP.ELF_SECTIONS_RAW, { shoff, shentsize, shnum, tableOnly: true }, Buffer.alloc(0));
    }
    return invoke(OP.ELF_SECTIONS_RAW, { shoff, shentsize, shnum, tableOnly: true }, buffer.subarray(shoff, tableEnd));
}

// Resolves section names through shstrtab; a missing shstrtab or out-of-range offset yields '' so a bad name is not
// fatal. Works both on full ELF buffers and standalone .shstrtab slices.
function readSectionNames(buf, entries, shstrndx) {
    const shstr = entries[shstrndx];
    const readName = (rel) => {
        if (!shstr || rel < 0) return "";
        const p = shstr.offset + rel;
        const limit = shstr.offset + shstr.size;
        if (p >= limit || limit > buf.length) return "";
        let end = p;
        while (end < limit && buf[end] !== 0) end++;
        return buf.toString("utf8", p, end);
    };
    return entries.map((entry) => readName(entry.nameOffset));
}

module.exports = {
    EM_ARM,
    EM_XTENSA,
    EM_RISCV,
    SUPPORTED_ELF32_MACHINES,
    isSupportedElf32Machine,
    readSectionNames,
    readElf32Header,
    readSectionEntries
};
