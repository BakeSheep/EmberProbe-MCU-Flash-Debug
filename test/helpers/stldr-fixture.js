"use strict";
const { buildElf32 } = require("./elf-fixture");

// Inert metadata fixture. No target instructions are executed in these tests.
function stldrFixture({
    start = 0x24000004,
    sector = 4096,
    read = true,
    size = 0x1000000,
    count = size / sector
} = {}) {
    const data = Buffer.alloc(200);
    data.write("fixture");
    for (const [offset, value] of [
        [104, 0x90000000],
        [108, size],
        [112, 256],
        [116, 255],
        [120, count],
        [124, sector]
    ])
        data.writeUInt32LE(value, offset);
    return buildElf32({
        sections: [
            { name: ".text", flags: 6, addr: start, size: 32 },
            { name: ".info", flags: 2, addr: 0x90000000, data }
        ],
        symbols: [
            ...["Init", "SectorErase", "Write", ...(read ? ["Read"] : [])].map((name, index) => ({
                name,
                value: start + index * 4 + 1,
                info: 18,
                size: 4
            })),
            { name: "StorageInfo", value: 0x90000000, section: 2, size: data.length }
        ]
    });
}
module.exports = { stldrFixture };
