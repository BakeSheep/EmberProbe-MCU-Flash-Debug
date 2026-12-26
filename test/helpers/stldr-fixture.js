"use strict";
const { buildElf32 } = require("./elf-fixture");

// Inert metadata fixture matching OpenOCD stldr.c ABI. No target instructions are executed in tests.
function stldrFixture({
    name = "fixture",
    base = 0x90000000,
    start = 0x24000004,
    relocatable = false,
    sector = 4096,
    size = 0x1000000,
    pageSize = 256,
    eraseValue = 0xff,
    count = size / sector,
    sectors = null,
    read = true,
    massErase = false,
    verify = false,
    checksum = false,
    omitSymbols = []
} = {}) {
    const groups = Array.isArray(sectors) && sectors.length ? sectors : [{ count, size: sector }];
    const totalSize = Array.isArray(sectors) && sectors.length
        ? sectors.reduce((sum, g) => sum + g.count * g.size, 0)
        : size;
    const data = Buffer.alloc(200);
    data.write(String(name).slice(0, 99), 0, "utf8");
    data.writeUInt16LE(1, 100); // device type
    data.writeUInt32LE(base >>> 0, 104);
    data.writeUInt32LE(totalSize >>> 0, 108);
    data.writeUInt32LE(pageSize >>> 0, 112);
    data.writeUInt32LE(eraseValue >>> 0, 116);
    groups.slice(0, 10).forEach((group, idx) => {
        data.writeUInt32LE(group.count >>> 0, 120 + idx * 8);
        data.writeUInt32LE(group.size >>> 0, 124 + idx * 8);
    });
    const codeAddr = relocatable ? 0x00000004 : start;
    const infoAddr = relocatable ? 0x00000100 : 0x90000000;
    const exported = [
        "Init",
        "SectorErase",
        "Write",
        ...(read ? ["Read"] : []),
        ...(massErase ? ["MassErase"] : []),
        ...(verify ? ["Verify"] : []),
        ...(checksum ? ["CheckSum"] : [])
    ].filter((sym) => !omitSymbols.includes(sym));

    return buildElf32({
        sections: [
            { name: ".text", flags: 6, addr: codeAddr, size: 64 },
            { name: ".info", flags: 2, addr: infoAddr, data }
        ],
        symbols: [
            ...exported.map((symName, index) => ({
                name: symName,
                value: codeAddr + index * 4 + 1,
                info: 18,
                size: 4
            })),
            ...(!omitSymbols.includes("StorageInfo")
                ? [{ name: "StorageInfo", value: infoAddr, section: 2, size: data.length }]
                : [])
        ]
    });
}

const { writeSegmentElf } = require("../../src/services/flashImageBounds");

function writeLoadableElf(targetPath, segments) {
    const chunks = [];
    const planSegments = [];
    let fileOffset = 0;
    for (const seg of segments) {
        const data = Buffer.from(seg.data);
        planSegments.push({
            fileOffset,
            loadAddr: seg.address >>> 0,
            size: data.length,
            flags: seg.flags ?? 5
        });
        chunks.push(data);
        fileOffset += data.length;
    }
    const blob = Buffer.concat(chunks);
    const fs = require("fs");
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    writeSegmentElf(blob, targetPath, {
        machine: 40,
        entry: planSegments[0]?.loadAddr || 0,
        segments: planSegments
    });
}

module.exports = { stldrFixture, buildStldrFixture: stldrFixture, writeLoadableElf };
