"use strict";
const fs = require("fs/promises");
const path = require("path");
const { buildElf32 } = require("./elf-fixture");

async function deploymentFixture(root) {
    await fs.mkdir(path.join(root, ".vscode"), { recursive: true });
    const code = Buffer.alloc(32, 0x23);
    code.writeUInt32LE(0x20010000, 0);
    code.writeUInt32LE(0x24000009, 4);
    const data = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const runtime = buildElf32({
        sections: [
            { name: ".isr_vector", flags: 2, addr: 0x24000000, offset: 0x1000, data: code.subarray(0, 8) },
            { name: ".text", flags: 6, addr: 0x24000008, offset: 0x1008, data: code.subarray(8) },
            { name: ".data", flags: 3, addr: 0x20000000, offset: 0x2000, data },
            { name: ".bss", type: 8, flags: 3, addr: 0x20000008, size: 0x100 }
        ],
        programHeaders: [
            { offset: 0, vaddr: 0x20000000, filesz: 0xb4, memsz: 0x14728 },
            { offset: 0x1000, vaddr: 0x24000000, filesz: 32, flags: 7 },
            { offset: 0x2000, vaddr: 0x20000000, paddr: 0x24000020, filesz: 8, flags: 6 }
        ]
    });
    await fs.writeFile(path.join(root, "runtime.elf"), runtime);
    await fs.writeFile(path.join(root, "application.bin"), Buffer.concat([code, data]));
    await fs.writeFile(path.join(root, "bootloader.bin"), Buffer.from([1, 2, 3, 4]));
    await fs.writeFile(path.join(root, "board.cfg"), "# trusted board fixture\n");
    const manifest = {
        schemaVersion: 1,
        profiles: [
            {
                id: "qspi-copy",
                configFiles: ["board.cfg"],
                partitions: [
                    { id: "boot", kind: "flash", role: "bootloader", address: "0x08000000", size: "0x20000" },
                    { id: "qspi", kind: "flash", role: "application", address: "0x90000000", size: "0x1000000" },
                    { id: "dtcm", kind: "ram", role: "runtime", address: "0x20000000", size: "0x20000" },
                    { id: "axi", kind: "ram", role: "runtime", address: "0x24000000", size: "0x80000" }
                ],
                images: [
                    {
                        id: "boot",
                        role: "bootloader",
                        partition: "boot",
                        file: "bootloader.bin",
                        address: "0x08000000"
                    },
                    {
                        id: "app",
                        role: "application",
                        partition: "qspi",
                        file: "application.bin",
                        address: "0x90000000"
                    }
                ],
                runtime: {
                    file: "runtime.elf",
                    vectorTable: "0x24000000",
                    mappings: [{ image: "app", storageAddress: "0x90000000", loadAddress: "0x24000000", size: 40 }]
                }
            }
        ]
    };
    const save = () => fs.writeFile(path.join(root, ".vscode/emberprobe.json"), JSON.stringify(manifest));
    await save();
    return { manifest, profile: manifest.profiles[0], save, code, data, runtime };
}
module.exports = { deploymentFixture };
