"use strict";
const { readElf32Header, readSectionEntries, EM_ARM } = require("../elfFormat");
const { OP, invoke, decodeElfSymbolsBinary } = require("../elfWasm");

const LAYOUT = "STM32H750VB-W25Q128-QSPI2";
const BASE = 0x90000000;
const SIZE = 0x1000000;

// Match the bundled stldr.c StorageInfo ABI. Parse metadata only with the same
// WASM ELF reader used elsewhere. Never send a discovery candidate to OpenOCD.
function inspectStldr(bytes) {
    const header = readElf32Header(bytes);
    if (header.machine !== EM_ARM || header.shentsize !== 40 || header.shnum > 512)
        throw new Error("Unsupported loader ELF");
    const sections = readSectionEntries(bytes, header);
    const allocated = sections.filter((s) => s.flags & 2);
    const code = allocated.filter((s) => s.flags & 4);
    const tables = sections.filter((s) => s.type === 2);
    if (
        code.length !== 1 ||
        code[0].type !== 1 ||
        tables.length !== 1 ||
        tables[0].entsize !== 16 ||
        tables[0].size > 65536 * 16 ||
        sections[tables[0].link]?.type !== 3 ||
        allocated.reduce((n, s) => n + s.size, 0) > 2 * 1024 * 1024 ||
        sections.some(
            (s) => (s.type !== 8 && s.size && s.offset + s.size > bytes.length) || s.addr + s.size > 0x100000000
        )
    )
        throw new Error("Unsupported loader sections");
    const { symbols, functions, warnings } = decodeElfSymbolsBinary(invoke(OP.ELF_SYMBOLS, null, bytes));
    const records = symbols.filter((s) => s.name === "StorageInfo");
    if (warnings.length || records.length !== 1 || records[0].size < 200 || records[0].size > 4096)
        throw new Error("Invalid StorageInfo");
    const record = records[0];
    const containers = allocated.filter(
        (s) => s.type === 1 && record.address >= s.addr && record.address + record.size <= s.addr + s.size
    );
    if (containers.length !== 1) throw new Error("Ambiguous StorageInfo");
    const section = containers[0];
    const at = section.offset + record.address - section.addr;
    const word = (offset) => bytes.readUInt32LE(at + offset);
    const base = word(104),
        size = word(108),
        page = word(112),
        count = word(120),
        sector = word(124);
    if (
        !size ||
        base + size > 0x100000000 ||
        !page ||
        !count ||
        count > 65536 ||
        count * sector !== size ||
        sector % page ||
        word(128) !== 0
    )
        throw new Error("Unsupported sector table");
    const start = code[0].addr,
        end = start + code[0].size;
    const exportsFunction = (name) => {
        const found = functions.filter((fn) => fn.name === name);
        return found.length === 1 && found[0].address >= start && found[0].address + Math.max(2, found[0].size) <= end;
    };
    if (!["Init", "SectorErase", "Write"].every(exportsFunction)) throw new Error("Missing loader function");
    return { base, size, page, sector, start, end, read: exportsFunction("Read"), erased: bytes[at + 116] };
}

function supportsLayout(info) {
    // Only fixed AXI SRAM loaders with room for the driver's return breakpoint
    // and stack. The default H7 work area is in DTCM, outside this interval.
    return (
        info.base === BASE &&
        info.size === SIZE &&
        info.page === 256 &&
        [4096, 65536].includes(info.sector) &&
        info.erased === 255 &&
        info.read &&
        info.start >= 0x24000004 &&
        info.start % 4 === 0 &&
        info.end + 1024 <= 0x24080000
    );
}
module.exports = { inspectStldr, supportsLayout, LAYOUT, BASE, SIZE };
