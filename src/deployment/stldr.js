"use strict";

const { createHash } = require("crypto");
const { readElf32Header, readSectionEntries, EM_ARM } = require("../elfFormat");
const { OP, invoke, decodeElfSymbolsBinary } = require("../elfWasm");
const { deploymentError, readBoundedFile, normalizeSha256 } = require("./schema");

const MAX_STLDR_BYTES = 16 * 1024 * 1024;
const STORAGE_INFO_NAME_SIZE = 100;
const STORAGE_INFO_SECTORS_OFFSET = 120;
const STORAGE_INFO_SECTORS_MAX_ITEMS = 10;
const STORAGE_INFO_MIN_SIZE = STORAGE_INFO_SECTORS_OFFSET + STORAGE_INFO_SECTORS_MAX_ITEMS * 8;

const STORAGE_TYPES = Object.freeze({
    1: "MCU_FLASH",
    2: "NAND_FLASH",
    3: "NOR_FLASH",
    4: "SRAM",
    5: "PSRAM",
    6: "PC_CARD",
    7: "SPI_FLASH",
    8: "I2C_FLASH",
    9: "SDRAM",
    10: "I2C_EEPROM"
});

function readNullTerminated(bytes, start, maxLen) {
    let end = start;
    while (end < start + maxLen && bytes[end] !== 0) end++;
    return bytes
        .subarray(start, end)
        .toString("utf8")
        .replace(/[\x00-\x1f\x7f]/g, "")
        .trim();
}

// Generic parser matching OpenOCD's src/flash/nor/stldr.c ABI.
// Supports arbitrary external base/size, up to 10 variable sector groups,
// relocatable or fixed-address loaders, and optional Read/MassErase/Verify exports.
function inspectStldrBuffer(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 52 || bytes.length > MAX_STLDR_BYTES) {
        throw new Error("Invalid loader buffer");
    }
    const header = readElf32Header(bytes);
    if (header.machine !== EM_ARM || header.shentsize !== 40 || header.shnum > 512) {
        throw new Error("Unsupported loader ELF");
    }
    const sections = readSectionEntries(bytes, header);
    const allocated = sections.filter((section) => (section.flags & 2) !== 0);
    const code = allocated.filter((section) => (section.flags & 4) !== 0);
    const symtabs = sections.filter((section) => section.type === 2);
    if (
        code.length !== 1 ||
        code[0].type !== 1 ||
        symtabs.length !== 1 ||
        symtabs[0].entsize !== 16 ||
        symtabs[0].size > 65536 * 16 ||
        sections[symtabs[0].link]?.type !== 3 ||
        allocated.reduce((sum, section) => sum + section.size, 0) > 2 * 1024 * 1024 ||
        sections.some(
            (section) =>
                (section.type !== 8 && section.size && section.offset + section.size > bytes.length) ||
                section.addr + section.size > 0x100000000
        )
    ) {
        throw new Error("Unsupported loader sections");
    }
    const { symbols, functions, warnings } = decodeElfSymbolsBinary(invoke(OP.ELF_SYMBOLS, null, bytes));
    const records = symbols.filter((symbol) => symbol.name === "StorageInfo");
    if (warnings.length || records.length !== 1 || records[0].size < STORAGE_INFO_MIN_SIZE || records[0].size > 4096) {
        throw new Error("Invalid StorageInfo");
    }
    const record = records[0];
    const containers = allocated.filter(
        (section) =>
            section.type === 1 &&
            record.address >= section.addr &&
            record.address + record.size <= section.addr + section.size
    );
    if (containers.length !== 1) throw new Error("Ambiguous StorageInfo");
    const container = containers[0];
    const at = container.offset + record.address - container.addr;
    if (at + STORAGE_INFO_MIN_SIZE > bytes.length) throw new Error("Truncated StorageInfo");

    const name = readNullTerminated(bytes, at, STORAGE_INFO_NAME_SIZE) || "External Flash";
    const type = bytes.readUInt16LE(at + 100);
    const base = bytes.readUInt32LE(at + 104);
    const size = bytes.readUInt32LE(at + 108);
    const pageSize = bytes.readUInt32LE(at + 112);
    const eraseValue = bytes[at + 116];

    if (!size || base + size > 0x100000000 || !pageSize) {
        throw new Error("Invalid StorageInfo geometry");
    }

    const sectors = [];
    let covered = 0;
    let totalSectors = 0;
    for (let i = 0; i < STORAGE_INFO_SECTORS_MAX_ITEMS; i++) {
        const entryOffset = at + STORAGE_INFO_SECTORS_OFFSET + i * 8;
        const count = bytes.readUInt32LE(entryOffset);
        if (!count) break;
        const sectorSize = bytes.readUInt32LE(entryOffset + 4);
        if (!sectorSize || count > 1048576 || sectorSize % pageSize !== 0) {
            throw new Error("Invalid StorageInfo sector entry");
        }
        sectors.push({ count, size: sectorSize });
        covered += count * sectorSize;
        totalSectors += count;
    }
    if (!sectors.length || covered !== size || totalSectors > 1048576) {
        throw new Error("Sector table does not match device size");
    }

    const codeStart = code[0].addr;
    const codeEnd = codeStart + code[0].size;
    const relocatable = (codeStart & 0xff000000) === 0;
    const hasExport = (fnName) => {
        const matches = functions.filter((fn) => fn.name === fnName);
        return (
            matches.length === 1 &&
            matches[0].address >= codeStart &&
            matches[0].address + Math.max(2, matches[0].size) <= codeEnd
        );
    };
    if (!["Init", "SectorErase", "Write"].every(hasExport)) {
        throw new Error("Missing mandatory loader functions (Init/SectorErase/Write)");
    }

    return {
        name,
        type,
        typeName: STORAGE_TYPES[type] || `TYPE_${type}`,
        base,
        size,
        end: base + size,
        pageSize,
        eraseValue,
        sectors,
        totalSectors,
        relocatable,
        codeStart,
        codeEnd,
        hasRead: hasExport("Read"),
        hasMassErase: hasExport("MassErase"),
        hasVerify: hasExport("Verify"),
        hasChecksum: hasExport("CheckSum")
    };
}

async function readStldrFile(root, relativeFile, expectedSha256 = undefined) {
    if (!/\.stldr$/i.test(relativeFile)) throw deploymentError("deployment.loaderHash", relativeFile);
    const loaded = await readBoundedFile(root, relativeFile, MAX_STLDR_BYTES);
    const sha256 = createHash("sha256").update(loaded.bytes).digest("hex");
    if (expectedSha256 !== undefined && sha256 !== normalizeSha256(expectedSha256)) {
        throw deploymentError("deployment.loaderHash", relativeFile);
    }
    try {
        return {
            file: relativeFile,
            path: loaded.path,
            bytes: loaded.bytes,
            sha256,
            info: inspectStldrBuffer(loaded.bytes)
        };
    } catch {
        throw deploymentError("deployment.loaderFormat", relativeFile);
    }
}

// Compute exact [firstSector..lastSector] and full-sector byte range for any [start, end) inside the external bank.
function sectorSpanForRange(info, start, end) {
    if (start < info.base || end > info.base + info.size || end <= start) {
        throw deploymentError("deployment.outsideExternal");
    }
    let cursor = info.base;
    let index = 0;
    let firstSector = -1;
    let lastSector = -1;
    let eraseStart = 0;
    let eraseEnd = 0;
    for (const group of info.sectors) {
        const groupEnd = cursor + group.count * group.size;
        if (end > cursor && start < groupEnd) {
            const localStart = Math.max(0, Math.floor((start - cursor) / group.size));
            const localEnd = Math.min(group.count - 1, Math.floor((end - 1 - cursor) / group.size));
            if (firstSector < 0) {
                firstSector = index + localStart;
                eraseStart = cursor + localStart * group.size;
            }
            lastSector = index + localEnd;
            eraseEnd = cursor + (localEnd + 1) * group.size;
        }
        cursor = groupEnd;
        index += group.count;
    }
    if (firstSector < 0 || lastSector < firstSector) throw deploymentError("deployment.outsideExternal");
    return { firstSector, lastSector, eraseStart, eraseEnd };
}

function formatSize(bytes) {
    if (bytes >= 1048576 && bytes % 1048576 === 0) return `${bytes / 1048576} MiB`;
    if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
    return `${bytes} B`;
}

function formatSectorSummary(info) {
    return info.sectors.map((group) => `${formatSize(group.size)} × ${group.count}`).join(" + ");
}

module.exports = {
    MAX_STLDR_BYTES,
    STORAGE_TYPES,
    inspectStldrBuffer,
    readStldrFile,
    sectorSpanForRange,
    formatSectorSummary,
    formatSize
};
