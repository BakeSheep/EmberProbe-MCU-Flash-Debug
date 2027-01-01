"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
    STM32F4_FLASH_BASE,
    KF_CMD,
    KF_OP_HELLO,
    KF_OP_ATTACH_LOAD,
    KF_OP_WRITE_CHUNK,
    KF_OP_FINISH_VERIFY,
    KF_OP_ERASE_MASK32,
    KF_OP_POLL_STATUS,
    KF_CAP_DUAL_BANK,
    KF_CAP_ASYNC_ERASE,
    KF_FLAG_LZ4,
    KF_FLAG_RESET_CRC,
    KF_ERASE_FLAG_ASYNC,
    stm32f4SectorSize,
    stm32f4SectorOffset,
    stm32HwCrc32,
    stm32HwCrc32Update,
    lz4CompressBlock,
    extractStm32F4FlashImage,
    isStm32F4Target,
    tryKittyFlash
} = require("../src/services/kittyFlashService");

function lz4DecompressBlock(src, dstCap) {
    const out = [];
    let ip = 0;
    while (ip < src.length) {
        const token = src[ip++];
        let litLen = token >> 4;
        if (litLen === 15) {
            let s;
            do {
                s = src[ip++];
                litLen += s;
            } while (s === 255);
        }
        for (let i = 0; i < litLen; i += 1) out.push(src[ip++]);
        if (ip >= src.length) break;
        const offset = src[ip] | (src[ip + 1] << 8);
        ip += 2;
        let matchLen = (token & 0x0f) + 4;
        if ((token & 0x0f) === 15) {
            let s;
            do {
                s = src[ip++];
                matchLen += s;
            } while (s === 255);
        }
        for (let i = 0; i < matchLen; i += 1) out.push(out[out.length - offset]);
        assert.ok(out.length <= dstCap);
    }
    return Buffer.from(out);
}

function buildSyntheticElf32(segments) {
    // 52-byte ELF32 header + N * 32-byte PT_LOAD program headers + payload data
    const phoff = 52;
    const phentsize = 32;
    let dataOff = phoff + segments.length * phentsize;
    const chunks = [];
    const phdrs = Buffer.alloc(segments.length * phentsize);
    segments.forEach((seg, idx) => {
        const base = idx * phentsize;
        phdrs.writeUInt32LE(1, base); // PT_LOAD
        phdrs.writeUInt32LE(dataOff, base + 4);
        phdrs.writeUInt32LE(seg.vaddr ?? seg.paddr, base + 8);
        phdrs.writeUInt32LE(seg.paddr, base + 12);
        phdrs.writeUInt32LE(seg.data.length, base + 16);
        phdrs.writeUInt32LE(seg.data.length, base + 20);
        chunks.push(seg.data);
        dataOff += seg.data.length;
    });
    const ehdr = Buffer.alloc(52);
    ehdr[0] = 0x7f;
    ehdr[1] = 0x45;
    ehdr[2] = 0x4c;
    ehdr[3] = 0x46;
    ehdr[4] = 1; // ELFCLASS32
    ehdr[5] = 1; // ELFDATA2LSB
    ehdr.writeUInt32LE(phoff, 28);
    ehdr.writeUInt16LE(phentsize, 42);
    ehdr.writeUInt16LE(segments.length, 44);
    return Buffer.concat([ehdr, phdrs, ...chunks]);
}

test("STM32F427 2MB dual-bank sector layout matches hardware map", () => {
    let bank1 = 0;
    let bank2 = 0;
    for (let s = 0; s < 12; s += 1) bank1 += stm32f4SectorSize(s);
    for (let s = 12; s < 24; s += 1) bank2 += stm32f4SectorSize(s);
    assert.equal(bank1, 1024 * 1024);
    assert.equal(bank2, 1024 * 1024);
    assert.equal(stm32f4SectorOffset(12), 1024 * 1024);
    assert.equal(stm32f4SectorSize(12), 16 * 1024);
    assert.equal(stm32f4SectorSize(16), 64 * 1024);
    assert.equal(stm32f4SectorSize(17), 128 * 1024);
});

test("LZ4 block compressor roundtrips firmware-like payload cleanly", () => {
    const raw = Buffer.alloc(8192);
    for (let i = 0; i < raw.length; i += 1) {
        raw[i] = i % 64 < 40 ? i & 0x0f : 0xff;
    }
    const comp = lz4CompressBlock(raw);
    assert.ok(comp.length < raw.length / 2, `expected >=2x ratio, got ${comp.length}`);
    const dec = lz4DecompressBlock(comp, raw.length);
    assert.deepEqual(dec, raw);
});

test("extractStm32F4FlashImage extracts PT_LOAD LMA segments from ELF32", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kf-elf-"));
    try {
        const elfPath = path.join(tmp, "app.elf");
        const seg0 = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
        const seg1 = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
        const elf = buildSyntheticElf32([
            { paddr: STM32F4_FLASH_BASE, vaddr: STM32F4_FLASH_BASE, data: seg0 },
            // .data in RAM with Flash LMA
            { paddr: STM32F4_FLASH_BASE + 16, vaddr: 0x20000000, data: seg1 }
        ]);
        await fs.writeFile(elfPath, elf);
        const res = await extractStm32F4FlashImage(elfPath);
        assert.equal(res.supported, true);
        assert.equal(res.image.length, 20);
        assert.deepEqual(res.image.subarray(0, 8), seg0);
        assert.deepEqual(res.image.subarray(8, 16), Buffer.alloc(8, 0xff));
        assert.deepEqual(res.image.subarray(16, 20), seg1);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test("tryKittyFlash executes incremental async-erase 0x8A flow and verifies HW CRC32", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kf-run-"));
    try {
        const binPath = path.join(tmp, "fw.bin");
        // 2 sectors (32 KB): sector 0 unchanged, sector 1 modified
        const img = Buffer.alloc(32 * 1024, 0x5a);
        for (let i = 16 * 1024; i < img.length; i += 1) img[i] = (i * 7) & 0xff;
        await fs.writeFile(binPath, img);

        const sec0Crc = stm32HwCrc32(img.subarray(0, 16 * 1024));
        const flashMem = Buffer.alloc(32 * 1024, 0xff);
        img.copy(flashMem, 0, 0, 16 * 1024);

        let runningCrc = 0xffffffff;
        let sawAsyncErase = false;
        let sawPollCount = 0;
        let eraseMaskSeen = 0;

        const mockConnection = {
            async dap(_slot, req) {
                assert.equal(req[0], KF_CMD);
                const op = req[1];
                if (op === KF_OP_HELLO) {
                    const r = Buffer.alloc(8);
                    r[0] = KF_CMD;
                    r[1] = 0;
                    r[2] = 1;
                    r[3] = 0x07 | KF_CAP_DUAL_BANK | KF_CAP_ASYNC_ERASE;
                    r.writeUInt16LE(960, 4);
                    r.writeUInt16LE(8192, 6);
                    return r;
                }
                if (op === KF_OP_ATTACH_LOAD) {
                    const secCnt = req[4];
                    assert.equal(secCnt, 2);
                    const r = Buffer.alloc(7 + secCnt * 4);
                    r[0] = KF_CMD;
                    r[1] = 0;
                    r.writeUInt32LE(0x2ba01477, 2);
                    r[6] = secCnt;
                    r.writeUInt32LE(sec0Crc, 7); // sector 0 matches!
                    r.writeUInt32LE(0x12345678, 11); // sector 1 differs
                    return r;
                }
                if (op === KF_OP_ERASE_MASK32) {
                    eraseMaskSeen = req.readUInt32LE(2);
                    sawAsyncErase = (req[6] & KF_ERASE_FLAG_ASYNC) !== 0;
                    return Buffer.from([KF_CMD, 0, 0, 0, 0, 0]);
                }
                if (op === KF_OP_POLL_STATUS) {
                    sawPollCount += 1;
                    // Return busy on first poll, idle on second poll
                    const busy = sawPollCount < 2 ? 1 : 0;
                    return Buffer.from([KF_CMD, 0, busy, 0, 0, 0, 0]);
                }
                if (op === KF_OP_WRITE_CHUNK) {
                    const addr = req.readUInt32LE(2);
                    const flags = req[6];
                    const rawLen = req.readUInt16LE(7);
                    const payLen = req.readUInt16LE(9);
                    const payload = req.subarray(11, 11 + payLen);
                    const raw = (flags & KF_FLAG_LZ4) !== 0 ? lz4DecompressBlock(payload, rawLen) : payload;
                    assert.equal(raw.length, rawLen);
                    if ((flags & KF_FLAG_RESET_CRC) !== 0) runningCrc = 0xffffffff;
                    raw.copy(flashMem, addr - STM32F4_FLASH_BASE);
                    runningCrc = stm32HwCrc32Update(runningCrc, raw);
                    return Buffer.from([KF_CMD, 0, 0, 0, 0, 0]);
                }
                if (op === KF_OP_FINISH_VERIFY) {
                    const r = Buffer.alloc(10);
                    r[0] = KF_CMD;
                    r[1] = 0;
                    r.writeUInt32LE(runningCrc >>> 0, 2);
                    r.writeUInt32LE(0, 6);
                    return r;
                }
                throw new Error(`unexpected op ${op}`);
            }
        };

        const res = await tryKittyFlash({
            target: { connection: mockConnection, slot: 0, binding: { expectedChip: "STM32F427IIH6" } },
            elfPath: binPath,
            mcuCore: "target/stm32f4x.cfg"
        });
        assert.equal(res.used, true);
        assert.equal(res.skipped, 1);
        assert.equal(res.totalSectors, 2);
        assert.equal(sawAsyncErase, true);
        assert.equal(sawPollCount, 2);
        assert.equal(eraseMaskSeen, 0x02);
        assert.deepEqual(flashMem, img);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test("tryKittyFlash falls back cleanly on non-STM32F4 or unsupported receiver", async () => {
    assert.equal(isStm32F4Target({ mcuCore: "target/stm32h7x.cfg" }), false);
    assert.equal(isStm32F4Target({ expectedChip: "STM32F407IGH6" }), true);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kf-fb-"));
    try {
        const binPath = path.join(tmp, "fw.bin");
        await fs.writeFile(binPath, Buffer.alloc(64, 0xaa));
        const res = await tryKittyFlash({
            target: {
                slot: 0,
                connection: {
                    async dap() {
                        return Buffer.from([KF_CMD, 0x01]); // unsupported
                    }
                }
            },
            elfPath: binPath,
            mcuCore: "target/stm32f4x.cfg"
        });
        assert.equal(res.used, false);
        assert.equal(res.reason, "receiver-unsupported");
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});
