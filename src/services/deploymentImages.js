"use strict";

const fs = require("fs/promises");
const crypto = require("crypto");
const path = require("path");
const { readElf32Header, readSectionEntries, readSectionNames } = require("../elfFormat");
const { loadAddress } = require("../memoryAnalysis");

const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const hex = (value) => `0x${value.toString(16)}`;
function invalid(message, code = "DEPLOYMENT_INVALID") {
    return Object.assign(new Error(message), { code, retryable: false });
}
function integer(value, label, signed = false) {
    if (
        (typeof value !== "string" && typeof value !== "number") ||
        String(value).length > 16 ||
        !/^-?(?:0x[\da-f]+|\d+)$/i.test(String(value))
    )
        throw invalid(`${label} must be an integer address or size`);
    const negative = String(value).startsWith("-");
    const number = Number(BigInt(negative ? String(value).slice(1) : String(value))) * (negative ? -1 : 1);
    if (!Number.isSafeInteger(number) || number < (signed ? -0xffffffff : 0) || number > 0xffffffff)
        throw invalid(`${label} is outside the ARM32 range`);
    return number;
}
function range(address, size) {
    if (
        !Number.isSafeInteger(address) ||
        address < 0 ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        address + size > 0x100000000
    )
        throw invalid("Image range exceeds the ARM32 address space");
    return { address, size };
}
async function boundedFile(file, limit = MAX_IMAGE_BYTES) {
    const canonical = await fs.realpath(file);
    const handle = await fs.open(canonical, "r");
    try {
        const before = await handle.stat();
        if (!before.isFile() || before.size > limit) throw invalid(`File exceeds its ${limit}-byte budget: ${file}`);
        const chunks = [];
        let size = 0;
        for (;;) {
            const bytes = Buffer.alloc(Math.min(65536, limit - size + 1));
            const { bytesRead } = await handle.read(bytes);
            if (!bytesRead) break;
            size += bytesRead;
            if (size > limit) throw invalid(`File exceeds its ${limit}-byte budget: ${file}`);
            chunks.push(bytes.subarray(0, bytesRead));
        }
        const after = await handle.stat();
        if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
            throw invalid(`File changed while reading: ${file}`, "DEPLOYMENT_CHANGED");
        const bytes = Buffer.concat(chunks);
        return { file: canonical, bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
    } finally {
        await handle.close();
    }
}
function elfImage(bytes, offset) {
    const header = readElf32Header(bytes);
    if (
        header.machine !== 40 ||
        !header.phnum ||
        header.phnum > 4096 ||
        header.phentsize < 32 ||
        header.phoff + header.phnum * header.phentsize > bytes.length
    )
        throw invalid("Invalid ARM ELF load table");
    const spans = [],
        headers = [];
    for (let index = 0; index < header.phnum; index++) {
        const at = header.phoff + index * header.phentsize;
        const segment = {
            type: bytes.readUInt32LE(at),
            offset: bytes.readUInt32LE(at + 4),
            vaddr: bytes.readUInt32LE(at + 8),
            paddr: bytes.readUInt32LE(at + 12),
            filesz: bytes.readUInt32LE(at + 16),
            memsz: bytes.readUInt32LE(at + 20)
        };
        headers.push(segment);
        if (segment.type !== 1) continue;
        range(segment.vaddr, segment.memsz);
        if (segment.filesz > segment.memsz || segment.offset + segment.filesz > bytes.length)
            throw invalid("ELF load segment exceeds the file or memory size");
        if (segment.filesz)
            spans.push({
                ...range(segment.paddr + offset, segment.filesz),
                data: bytes.subarray(segment.offset, segment.offset + segment.filesz)
            });
    }
    let sections = [];
    if (header.shnum > 4096) throw invalid("ELF section budget exceeded (4096)");
    if (header.shnum) {
        const entries = readSectionEntries(bytes, header);
        const names = readSectionNames(bytes, entries, header.shstrndx);
        sections = entries.flatMap((section, index) => {
            if (!(section.flags & 2) || section.type === 8 || !section.size) return [];
            const address = loadAddress(section, headers);
            if (address === null || section.offset + section.size > bytes.length)
                throw invalid("Cannot resolve an allocated ELF section's load bytes");
            return [
                {
                    name: names[index],
                    ...range(section.addr + offset, section.size),
                    loadAddress: range(address + offset, section.size).address,
                    writable: !!(section.flags & 1),
                    executable: !!(section.flags & 4),
                    data: bytes.subarray(section.offset, section.offset + section.size)
                }
            ];
        });
    }
    return { spans, sections };
}
function hexImage(bytes, offset) {
    let base = 0,
        ended = false;
    const spans = [];
    let active;
    for (const text of bytes
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())) {
        if (!text) continue;
        if (ended || !/^:[\da-f]+$/i.test(text) || text.length > 521 || text.length % 2 !== 1)
            throw invalid("Invalid Intel HEX record");
        const record = Buffer.from(text.slice(1), "hex");
        if (record.length < 5) throw invalid("Truncated Intel HEX record");
        const count = record[0],
            address = record.readUInt16BE(1),
            type = record[3];
        if (record.length !== count + 5 || record.reduce((sum, byte) => sum + byte, 0) % 256)
            throw invalid("Invalid Intel HEX checksum or length");
        if (type === 0 && count) {
            const span = range(base + address + offset, count);
            if (active && active.address + active.size === span.address) {
                active.size += count;
                active.chunks.push(record.subarray(4, 4 + count));
            } else {
                if (spans.length >= 4096) throw invalid("Intel HEX range budget exceeded (4096)");
                active = { ...span, chunks: [record.subarray(4, 4 + count)] };
                spans.push(active);
            }
        } else if (type === 0) continue;
        else if (type === 1 && count === 0 && address === 0) ended = true;
        else if ((type === 2 || type === 4) && count === 2 && address === 0)
            base = record.readUInt16BE(4) * (type === 2 ? 16 : 65536);
        else if ((type === 3 || type === 5) && count === 4 && address === 0) continue;
        else throw invalid("Unsupported Intel HEX record");
    }
    if (!ended) throw invalid("Intel HEX EOF is missing");
    return {
        spans: spans.map(({ address, size, chunks }) => ({ address, size, data: Buffer.concat(chunks) })),
        sections: []
    };
}
function nonoverlapping(spans) {
    const sorted = [...spans].sort((a, b) => a.address - b.address);
    for (let index = 1; index < sorted.length; index++)
        if (sorted[index].address < sorted[index - 1].address + sorted[index - 1].size)
            throw invalid("Image byte ranges overlap");
    return sorted;
}
async function readImage(file, options = {}) {
    const artifact = await boundedFile(file);
    const format = options.format || path.extname(file).slice(1).toLowerCase();
    const offset = options.offset === undefined ? 0 : integer(options.offset, "offset", true);
    let image;
    if (format === "bin") {
        if (options.address === undefined || options.offset !== undefined)
            throw invalid("BIN requires address and forbids offset");
        image = {
            spans: [{ ...range(integer(options.address, "address"), artifact.bytes.length), data: artifact.bytes }],
            sections: []
        };
    } else {
        if (options.address !== undefined) throw invalid("Use offset, not address, for ELF/HEX");
        if (format === "elf" || format === "axf" || format === "out") image = elfImage(artifact.bytes, offset);
        else if (format === "hex") image = hexImage(artifact.bytes, offset);
        else throw invalid("Images must be ELF, HEX or BIN");
    }
    if (!image.spans.length || image.spans.some((span) => !span.size)) throw invalid("Image contains no load bytes");
    if (image.spans.reduce((sum, span) => sum + span.size, 0) > MAX_IMAGE_BYTES)
        throw invalid("Image transfer budget exceeded (64 MiB)");
    return { ...artifact, format, ...image, spans: nonoverlapping(image.spans) };
}
function bytesAt(spans, address, size) {
    const end = address + size;
    const parts = [];
    for (const span of [...spans].sort((a, b) => a.address - b.address)) {
        if (span.address + span.size <= address) continue;
        if (span.address > address) break;
        const length = Math.min(end - address, span.address + span.size - address);
        parts.push(span.data.subarray(address - span.address, address - span.address + length));
        address += length;
        if (address === end) return Buffer.concat(parts);
    }
    throw invalid("Mapping references bytes absent from the image");
}

module.exports = { MAX_IMAGE_BYTES, boundedFile, readImage, bytesAt, nonoverlapping, integer, range, invalid, hex };
