"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildElf32 } = require("./helpers/elf-fixture");
const { scenario } = require("./helpers/scenario");
const { imageRanges, elfLoadPlan, writeSegmentElf } = require("../src/services/flashImageBounds");
const { readElf32Header, readSectionEntries, readSectionNames, EM_RISCV, EM_XTENSA } = require("../src/elfFormat");
const {
    buildFlashBoundsCommand,
    buildFlashProgramCommand,
    requiresFlashBounds
} = require("../src/hardware/openocdFlash");
const { diagnoseOpenOcdFailure } = require("../src/hardware/openocdDiagnostics");
const { parseLine } = require("../src/openocdRunner");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-image-bounds-"));
try {
    scenario("Read only ELF32 fields from padded tables and validate the original file extent", () => {
        const { loadModule } = require("./helpers/load-module");
        const { elfLoadPlan: inspect } = loadModule("src/services/flashImageBounds.js", {
            fs: {
                ...fs,
                readSync(fd, buffer, offset, length, position) {
                    assert(length <= 52, "padded entries must be read individually");
                    return fs.readSync(fd, buffer, offset, length, position);
                }
            }
        });
        const file = path.join(directory, "wide-tables.elf");
        const address = 0x08000000;
        const original = buildElf32({
            sections: [{ name: ".text", flags: 6, addr: address, offset: 128, size: 4 }],
            programHeaders: [{ type: 0 }, { offset: 128, vaddr: address, paddr: address, filesz: 4 }]
        });
        const header = readElf32Header(original);
        const stride = 65535;
        const phoff = original.length;
        const shoff = phoff + stride * header.phnum;
        const padded = Buffer.alloc(shoff + stride * header.shnum);
        original.copy(padded);
        padded.writeUInt32LE(phoff, 28);
        padded.writeUInt32LE(shoff, 32);
        padded.writeUInt16LE(stride, 42);
        padded.writeUInt16LE(stride, 46);
        for (const [start, dest, count, width] of [
            [header.phoff, phoff, header.phnum, 32],
            [header.shoff, shoff, header.shnum, 40]
        ]) {
            for (let i = 0; i < count; i++)
                original.copy(padded, dest + i * stride, start + i * width, start + (i + 1) * width);
        }
        fs.writeFileSync(file, padded);
        assert.deepStrictEqual(inspect(file).sectionRanges, [[address, address + 4]]);
        fs.truncateSync(file, padded.length - 1);
        assert.throws(() => inspect(file), /Invalid ELF load section table/);
        fs.truncateSync(file, shoff - 1);
        assert.throws(() => inspect(file), /Invalid ELF load segment table/);
    });

    scenario("Use ELF physical load addresses including SRAM data and ignore BSS", () => {
        assert(requiresFlashBounds("gigadevice/gd32f30x-3072.cfg"));
        assert(requiresFlashBounds("artery/at32f4x-1024.cfg"));
        assert(requiresFlashBounds("artery/at32f43x-1024.cfg"));
        const file = path.join(directory, "app.elf");
        const flash = 0x08000000;
        const ram = 0x20000000;
        fs.writeFileSync(
            file,
            buildElf32({
                sections: [
                    { name: ".text", flags: 6, addr: flash, offset: 128, size: 8 },
                    { name: ".data", flags: 3, addr: ram, offset: 136, size: 4 },
                    { name: ".bss", flags: 3, addr: ram + 4, type: 8, size: 256 }
                ],
                programHeaders: [
                    { offset: 128, vaddr: flash, paddr: flash, filesz: 8 },
                    { offset: 136, vaddr: ram, paddr: flash + 8, filesz: 4, memsz: 260 }
                ]
            })
        );
        const expected = [
            [flash, flash + 8],
            [flash + 8, flash + 12]
        ];
        assert.deepStrictEqual(imageRanges({ file }), expected);
        assert.deepStrictEqual(imageRanges({ file }, true), expected);
        const zeroPaddrElf = path.join(directory, "zero-paddr.elf");
        fs.writeFileSync(
            zeroPaddrElf,
            buildElf32({
                sections: [
                    { name: ".text", flags: 6, addr: flash, offset: 160, size: 8 },
                    { name: ".rodata", flags: 2, addr: flash + 8, offset: 168, size: 4 }
                ],
                programHeaders: [
                    { type: 0x70000001, offset: 160, vaddr: flash, paddr: flash, filesz: 8, memsz: 8 },
                    { offset: 160, vaddr: flash, paddr: 0, filesz: 8, memsz: 8 },
                    { offset: 168, vaddr: flash + 8, paddr: 0, filesz: 4, memsz: 4 }
                ]
            })
        );
        assert.deepStrictEqual(imageRanges({ file: zeroPaddrElf }), expected);
        assert.deepStrictEqual(imageRanges({ file: zeroPaddrElf }, true), expected);
        assert.throws(() => imageRanges({ file, offset: "-0x08000001" }), /32-bit address range/);
        const command = buildFlashProgramCommand('"app.elf"', 0, expected);
        assert(command.includes(`{${flash} ${flash + 12}}`), "adjacent intervals are merged");
        assert(command.indexOf("_ep_flash_check") < command.indexOf("set ::_ep_flash_base [_ep_flash_boost"));
        assert.throws(() => buildFlashBoundsCommand([[0x08000000, 0x100000001]]), /address interval/);
    });

    scenario("Validate programmed addresses in HEX and BIN including relocation and malformed input", () => {
        const hex = path.join(directory, "app.hex");
        fs.writeFileSync(hex, ":020000040800F2\n:01001000AA45\n:00000001FF\n");
        assert.deepStrictEqual(imageRanges({ file: hex, format: "hex", offset: "0x100" }), [[0x08000110, 0x08000111]]);
        fs.appendFileSync(hex, ":01001000AA45\n");
        assert.throws(() => imageRanges({ file: hex, format: "hex" }), /Intel HEX record/);
        const bin = path.join(directory, "app.bin");
        fs.writeFileSync(bin, Buffer.alloc(8));
        assert.deepStrictEqual(imageRanges({ file: bin, format: "bin", address: "0x08000000" }), [
            [0x08000000, 0x08000008]
        ]);
        assert.throws(() => imageRanges({ file: bin, format: "bin", address: "0xfffffffc" }), /32-bit address range/);
        const error = diagnoseOpenOcdFailure([
            "EP_FLASH_BOUNDS_ERROR Image address 0x08010000 is outside the configured Flash banks"
        ]);
        assert.strictEqual(error.code, "FLASH_IMAGE_OUT_OF_RANGE");
        assert.strictEqual(error.retryable, false);
        assert.strictEqual(
            parseLine("EP_FLASH_BOUNDS_ERROR Image address 0x08010000 is outside the configured Flash banks")?.stage,
            "error"
        );
        assert.strictEqual(
            parseLine("GD32 Flash bank: device reports 32 KiB, configuration specifies 64 KiB")?.stage,
            "error"
        );
        const guard = diagnoseOpenOcdFailure([
            "GD32 Flash bank: device reports 32 KiB, configuration specifies 64 KiB",
            "target/gigadevice/gd32f1x0.cfg:39: Error:",
            "shutdown error"
        ]);
        assert.match(guard.message, /device reports 32 KiB/);
    });
    scenario("Detect uncovered non-zero PT_LOAD payload (Keil scatter-loading) and materialize segment ELF", () => {
        const flash = 0x08000000;
        const keilElf = path.join(directory, "keil-scatter.elf");
        const payload = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x01, 0xaa, 0xbb, 0xcc]);
        fs.writeFileSync(
            keilElf,
            buildElf32({
                sections: [{ name: "ER_IROM1", flags: 6, addr: flash, offset: 128, data: payload, size: 8 }],
                programHeaders: [{ offset: 128, vaddr: flash, paddr: flash, filesz: 12, memsz: 12, flags: 5 }]
            })
        );
        const plan = elfLoadPlan(keilElf);
        assert.strictEqual(plan.needsSegmentElf, true);
        assert.deepStrictEqual(imageRanges({ file: keilElf }, true), [[flash, flash + 12]]);

        const materialized = path.join(directory, "keil-load.elf");
        writeSegmentElf(keilElf, materialized, plan);
        const synthBuf = fs.readFileSync(materialized);
        const header = readElf32Header(synthBuf);
        const sections = readSectionEntries(synthBuf, header);
        const names = readSectionNames(synthBuf, sections, header.shstrndx);
        const loadSec = sections[names.indexOf(".ep_load_0")];
        assert(loadSec, "materialized ELF contains .ep_load_0");
        assert.strictEqual(loadSec.addr, flash);
        assert.strictEqual(loadSec.size, 12);
        assert.deepStrictEqual(synthBuf.subarray(loadSec.offset, loadSec.offset + loadSec.size), payload);
        assert.strictEqual(elfLoadPlan(materialized).needsSegmentElf, false);

        // Zero-filled inter-section alignment padding inside PT_LOAD stays on direct -target-download.
        const gnuElf = path.join(directory, "gnu-padded.elf");
        fs.writeFileSync(
            gnuElf,
            buildElf32({
                sections: [
                    { name: ".isr_vector", flags: 6, addr: flash, offset: 128, data: Buffer.from([1, 2, 3, 4]) },
                    { name: ".text", flags: 6, addr: flash + 8, offset: 136, data: Buffer.from([5, 6, 7, 8]) }
                ],
                programHeaders: [{ offset: 128, vaddr: flash, paddr: flash, filesz: 12, memsz: 12, flags: 5 }]
            })
        );
        assert.strictEqual(elfLoadPlan(gnuElf).needsSegmentElf, false);

        // Multi-PT_LOAD ELF with separate physical load address and uncovered tail materializes all segments.
        const multiElf = path.join(directory, "multi-load.elf");
        const seg0 = Buffer.from([0x11, 0x22, 0x33, 0x44, 0xde, 0xad, 0xbe, 0xef]);
        const seg1 = Buffer.from([0xfe, 0xed, 0xfa, 0xce]);
        fs.writeFileSync(
            multiElf,
            buildElf32({
                sections: [
                    { name: "ER_IROM1", flags: 6, addr: flash, offset: 160, data: seg0, size: 4 },
                    { name: ".data", flags: 3, addr: 0x20000000, offset: 176, data: seg1, size: 4 }
                ],
                programHeaders: [
                    { offset: 160, vaddr: flash, paddr: flash, filesz: 8, memsz: 8, flags: 5 },
                    { offset: 176, vaddr: 0x20000000, paddr: flash + 0x1000, filesz: 4, memsz: 4, flags: 6 }
                ]
            })
        );
        const multiPlan = elfLoadPlan(multiElf);
        assert.strictEqual(multiPlan.needsSegmentElf, true);
        assert.deepStrictEqual(imageRanges({ file: multiElf }, true), [
            [flash, flash + 8],
            [flash + 0x1000, flash + 0x1004]
        ]);
        const multiOut = path.join(directory, "multi-load-out.elf");
        writeSegmentElf(multiElf, multiOut, multiPlan);
        const multiBuf = fs.readFileSync(multiOut);
        const multiHdr = readElf32Header(multiBuf);
        const multiSecs = readSectionEntries(multiBuf, multiHdr);
        const multiNames = readSectionNames(multiBuf, multiSecs, multiHdr.shstrndx);
        const s0 = multiSecs[multiNames.indexOf(".ep_load_0")];
        const s1 = multiSecs[multiNames.indexOf(".ep_load_1")];
        assert.strictEqual(s0.addr, flash);
        assert.deepStrictEqual(multiBuf.subarray(s0.offset, s0.offset + s0.size), seg0);
        assert.strictEqual(s1.addr, flash + 0x1000);
        assert.deepStrictEqual(multiBuf.subarray(s1.offset, s1.offset + s1.size), seg1);

        // Overlapping PT_LOAD segments with conflicting physical addresses still fail closed.
        const ambiguousElf = path.join(directory, "ambiguous-load.elf");
        fs.writeFileSync(
            ambiguousElf,
            buildElf32({
                sections: [{ name: ".text", flags: 6, addr: flash, offset: 160, data: Buffer.from([1, 2, 3, 4]) }],
                programHeaders: [
                    { offset: 160, vaddr: flash, paddr: flash, filesz: 4, memsz: 4, flags: 5 },
                    { offset: 160, vaddr: flash, paddr: flash + 0x1000, filesz: 4, memsz: 4, flags: 5 }
                ]
            })
        );
        assert.throws(() => elfLoadPlan(ambiguousElf), /unambiguous load address/);

        // Unaligned load address uses p_align/sh_addralign = 1 to preserve p_offset % p_align === p_vaddr % p_align.
        const unalignedElf = path.join(directory, "unaligned-load.elf");
        fs.writeFileSync(
            unalignedElf,
            buildElf32({
                sections: [],
                programHeaders: [{ offset: 128, vaddr: flash + 2, paddr: flash + 2, filesz: 4, memsz: 4, flags: 5 }]
            })
        );
        const unalignedPlan = elfLoadPlan(unalignedElf);
        assert.strictEqual(unalignedPlan.needsSegmentElf, true);
        const unalignedOut = path.join(directory, "unaligned-out.elf");
        writeSegmentElf(unalignedElf, unalignedOut, unalignedPlan);
        const unalignedBuf = fs.readFileSync(unalignedOut);
        const unalignedHdr = readElf32Header(unalignedBuf);
        assert.strictEqual(unalignedBuf.readUInt32LE(unalignedHdr.phoff + 28), 1);
        const unalignedSecs = readSectionEntries(unalignedBuf, unalignedHdr);
        assert.strictEqual(unalignedBuf.readUInt32LE(unalignedHdr.shoff + unalignedHdr.shentsize + 32), 1);
        assert.strictEqual(unalignedSecs[1].addr, flash + 2);
    });
    scenario("Keep independent calibration sections in GDB downloads and relocated Flash bounds", () => {
        const flash = 0x08000000;
        const calibration = {
            name: ".calibration",
            addr: flash + 0x1000,
            offset: 144,
            flags: 3,
            data: Buffer.from([11, 22, 33, 44])
        };
        const text = { name: ".text", addr: flash, offset: 128, flags: 6, data: Buffer.from([1, 2, 3, 4]) };
        const header = { offset: text.offset, vaddr: flash, filesz: 4, flags: 5 };
        const file = path.join(directory, "calibration.elf");
        const expected = [
            [flash + 16, flash + 20],
            [calibration.addr + 16, calibration.addr + 20]
        ];
        fs.writeFileSync(file, buildElf32({ sections: [text, calibration], programHeaders: [header] }));
        assert.strictEqual(elfLoadPlan(file).needsSegmentElf, false);
        assert.deepStrictEqual(imageRanges({ file, offset: 16 }, true), expected);
        assert.deepStrictEqual(imageRanges({ file, offset: 16 }), [expected[0]], "OpenOCD loads PT_LOAD only");
        fs.writeFileSync(file, buildElf32({ sections: [calibration] }));
        assert.deepStrictEqual(imageRanges({ file, offset: 16 }, true), [expected[1]]);

        // A scatter-loading tail requires a synthetic image that includes the independent section exactly once.
        const payload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
        fs.writeFileSync(
            file,
            buildElf32({
                sections: [{ ...text, data: payload, size: 4 }, calibration],
                programHeaders: [{ ...header, filesz: payload.length }]
            })
        );
        const plan = elfLoadPlan(file, 16);
        assert.strictEqual(plan.needsSegmentElf, true);
        assert.deepStrictEqual(imageRanges({ file, offset: 16 }, true), [[flash + 16, flash + 24], expected[1]]);
        const output = path.join(directory, "complete-calibration.elf");
        writeSegmentElf(file, output, plan);
        const buffer = fs.readFileSync(output);
        const result = readSectionEntries(buffer, readElf32Header(buffer)).filter((section) => section.flags & 2);
        assert.deepStrictEqual(
            result.map(({ addr, flags, offset, size }) => [addr, flags, buffer.subarray(offset, offset + size)]),
            [
                [flash, 6, payload],
                [calibration.addr, calibration.flags, calibration.data]
            ]
        );
    });

    scenario(
        "Reject ambiguous mappings, truncated sections and overflowing calibration addresses before transfer",
        () => {
            const flash = 0x08000000;
            const ram = 0x20000000;
            const header = { offset: 128, vaddr: ram, paddr: flash, filesz: 8, memsz: 16 };
            const section = {
                name: ".calibration",
                addr: flash + 0x1000,
                offset: 144,
                flags: 2,
                data: Buffer.alloc(4)
            };
            const file = path.join(directory, "invalid-calibration.elf");
            for (const fields of [{ offset: 134 }, { addr: ram + 14 }, { addr: flash + 6 }]) {
                fs.writeFileSync(file, buildElf32({ sections: [{ ...section, ...fields }], programHeaders: [header] }));
                assert.throws(() => elfLoadPlan(file), /unambiguous load address/);
            }
            fs.writeFileSync(
                file,
                buildElf32({
                    sections: [section, { ...section, name: ".settings", offset: 160, addr: section.addr + 2 }]
                })
            );
            assert.throws(() => elfLoadPlan(file), /unambiguous load address/);
            for (const fields of [{ size: 4096 }, { addr: 0xfffffffe }]) {
                fs.writeFileSync(file, buildElf32({ sections: [{ ...section, ...fields }] }));
                assert.throws(() => elfLoadPlan(file, -16), /exceeds the file or memory range/);
            }
            fs.writeFileSync(file, buildElf32({ sections: [{ ...section, addr: 0xfffffffc }] }));
            assert.throws(() => elfLoadPlan(file, 1), /32-bit address range/);
            fs.writeFileSync(file, buildElf32({ sections: [{ ...section, type: 7 }], programHeaders: [header] }));
            assert.throws(() => elfLoadPlan(file), /special section outside its load segments/);
        }
    );

    scenario("Bound the combined segment payload and temporary ELF before copying", () => {
        const source = path.join(directory, "overlapping-large-load.elf");
        const output = path.join(directory, "overlapping-large-output.elf");
        const fileOffset = 1024;
        const segmentSize = 8 * 1024 * 1024;
        const programHeaders = Array.from({ length: 9 }, (_, index) => ({
            offset: fileOffset,
            vaddr: 0x08000000 + index * segmentSize,
            filesz: segmentSize
        }));
        fs.writeFileSync(source, buildElf32({ programHeaders }));
        fs.truncateSync(source, fileOffset + segmentSize);
        assert.throws(() => elfLoadPlan(source), /segment payload exceeds the 64 MiB limit/);
        fs.writeFileSync(
            source,
            buildElf32({
                sections: [{ name: ".calibration", addr: 0x20000000, offset: 512, flags: 2, size: 4 }],
                programHeaders: programHeaders.slice(0, 8)
            })
        );
        fs.truncateSync(source, fileOffset + segmentSize);
        assert.throws(() => elfLoadPlan(source), /segment payload exceeds the 64 MiB limit/);
        assert.throws(
            () =>
                writeSegmentElf(source, output, {
                    segments: programHeaders.map(({ vaddr }) => ({ fileOffset, loadAddr: vaddr, size: segmentSize }))
                }),
            /segment payload exceeds the 64 MiB limit/
        );
        assert.throws(
            () =>
                writeSegmentElf(source, output, {
                    segments: [{ fileOffset, loadAddr: 0x08000000, size: 64 * 1024 * 1024 }]
                }),
            /Temporary ELF exceeds the 64 MiB limit/
        );
        assert.throws(
            () => writeSegmentElf(source, output, { segments: Array(4095).fill({ size: 1 }) }),
            /header limit/
        );
        assert.strictEqual(fs.existsSync(output), false);
    });

    scenario("Plan and materialize 32-bit RISC-V and Xtensa load images while rejecting unsupported machines", () => {
        const rvElf = path.join(directory, "ch32v.elf");
        const rvPayload = Buffer.from([0x13, 0x00, 0x00, 0x00, 0x67, 0x80, 0x00, 0x00]);
        fs.writeFileSync(
            rvElf,
            buildElf32({
                machine: EM_RISCV,
                sections: [{ name: ".init", flags: 6, addr: 0x00000000, offset: 128, data: rvPayload, size: 4 }],
                programHeaders: [{ offset: 128, vaddr: 0x00000000, paddr: 0x00000000, filesz: 8, memsz: 8, flags: 5 }],
                layout: { flags: 0x11, entry: 0x00000000 }
            })
        );
        const rvPlan = elfLoadPlan(rvElf);
        assert.strictEqual(rvPlan.needsSegmentElf, true);
        assert.strictEqual(rvPlan.machine, EM_RISCV);
        assert.strictEqual(rvPlan.flags, 0x11);
        assert.deepStrictEqual(imageRanges({ file: rvElf }, true), [[0x00000000, 0x00000008]]);
        const rvOut = path.join(directory, "ch32v-load.elf");
        writeSegmentElf(rvElf, rvOut, rvPlan);
        const rvBuf = fs.readFileSync(rvOut);
        assert.strictEqual(readElf32Header(rvBuf).machine, EM_RISCV);
        assert.strictEqual(rvBuf.readUInt32LE(36), 0x11, "e_flags is preserved in synthesized RISC-V ELF");

        const xtElf = path.join(directory, "esp32.elf");
        const iram = Buffer.from([0x36, 0x41, 0x00, 0xf0]);
        const irom = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x11, 0x22]);
        fs.writeFileSync(
            xtElf,
            buildElf32({
                machine: EM_XTENSA,
                sections: [
                    { name: ".iram0.text", flags: 6, addr: 0x40080000, offset: 160, data: iram, size: 4 },
                    { name: ".flash.text", flags: 6, addr: 0x42000020, offset: 176, data: irom, size: 4 }
                ],
                programHeaders: [
                    { offset: 160, vaddr: 0x40080000, paddr: 0x40080000, filesz: 4, memsz: 4, flags: 5 },
                    { offset: 176, vaddr: 0x42000020, paddr: 0x42000020, filesz: 8, memsz: 8, flags: 5 }
                ],
                layout: { flags: 0x300, entry: 0x40080000 }
            })
        );
        const xtPlan = elfLoadPlan(xtElf);
        assert.strictEqual(xtPlan.needsSegmentElf, true);
        assert.deepStrictEqual(imageRanges({ file: xtElf }, true), [
            [0x40080000, 0x40080004],
            [0x42000020, 0x42000028]
        ]);
        const xtOut = path.join(directory, "esp32-load.elf");
        writeSegmentElf(xtElf, xtOut, xtPlan);
        const xtBuf = fs.readFileSync(xtOut);
        assert.strictEqual(readElf32Header(xtBuf).machine, EM_XTENSA);
        assert.strictEqual(xtBuf.readUInt32LE(36), 0x300, "e_flags is preserved in synthesized Xtensa ELF");

        const x86Elf = path.join(directory, "x86.elf");
        fs.writeFileSync(
            x86Elf,
            buildElf32({
                machine: 0x03,
                sections: [{ name: ".text", flags: 6, addr: 0x08000000, offset: 128, size: 4 }],
                programHeaders: [{ offset: 128, vaddr: 0x08000000, paddr: 0x08000000, filesz: 4, memsz: 4, flags: 5 }]
            })
        );
        assert.throws(() => elfLoadPlan(x86Elf), /ARM, RISC-V, or Xtensa/);
    });
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
