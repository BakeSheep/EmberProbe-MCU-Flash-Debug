"use strict";
const fs = require("fs/promises");

const STM32F4_FLASH_BASE = 0x08000000;
const STM32F4_FLASH_MAX = 0x08200000; // 2 MB Dual Bank (F407: 1 MB, F427: 2 MB)

const KF_CMD = 0x8a;
const KF_OP_HELLO = 0x00;
const KF_OP_ATTACH_LOAD = 0x01;
const KF_OP_ERASE_MASK = 0x02;
const KF_OP_WRITE_CHUNK = 0x03;
const KF_OP_FINISH_VERIFY = 0x04;
const KF_OP_ERASE_MASK32 = 0x05;
const KF_OP_POLL_STATUS = 0x06;

const KF_CAP_DUAL_BANK = 0x08;
const KF_CAP_ASYNC_ERASE = 0x10;

const KF_FLAG_LZ4 = 0x01;
const KF_FLAG_RESET_CRC = 0x02;
const KF_ERASE_FLAG_ASYNC = 0x01;

const KF_MAX_SECTORS = 24;
const KF_MAX_CHUNK_PAYLOAD = 960;
const KF_PIPELINE_DEPTH = 4;

/** STM32F407/F427 sector size (Bank 1: 0..11 = 1 MB, Bank 2: 12..23 = 1 MB). */
function stm32f4SectorSize(idx) {
    const m = idx >= 12 ? idx - 12 : idx;
    if (m < 4) return 16 * 1024;
    if (m === 4) return 64 * 1024;
    return 128 * 1024;
}

function stm32f4SectorOffset(idx) {
    let sum = 0;
    for (let i = 0; i < idx; i += 1) sum += stm32f4SectorSize(i);
    return sum;
}

/** Exact match for STM32F4 hardware CRC unit (32-bit LE word, poly 0x04C11DB7, init 0xFFFFFFFF). */
function stm32HwCrc32Update(crcInit, buf) {
    let crc = crcInit >>> 0;
    for (let off = 0; off + 4 <= buf.length; off += 4) {
        const word = buf.readUInt32LE(off);
        crc = (crc ^ word) >>> 0;
        for (let bit = 0; bit < 32; bit += 1) {
            if (crc & 0x80000000) crc = (((crc << 1) >>> 0) ^ 0x04c11db7) >>> 0;
            else crc = (crc << 1) >>> 0;
        }
    }
    return crc >>> 0;
}

function stm32HwCrc32(buf) {
    return stm32HwCrc32Update(0xffffffff, buf);
}

function pushExtLen(out, rem) {
    let left = rem;
    while (left >= 255) {
        out.push(255);
        left -= 255;
    }
    out.push(left);
}

function emitLiterals(out, src, start, end, matchNibble) {
    const litLen = end - start;
    out.push(((Math.min(litLen, 15) & 0x0f) << 4) | (matchNibble & 0x0f));
    if (litLen >= 15) pushExtLen(out, litLen - 15);
    for (let i = start; i < end; i += 1) out.push(src[i]);
}

/** Pure-JS standard LZ4 block compressor compatible with KittyFlash::Lz4DecompressBlock. */
function lz4CompressBlock(src) {
    const HASH_BITS = 12;
    const HASH_SIZE = 1 << HASH_BITS;
    const MIN_MATCH = 4;
    const MFLIMIT = 12;

    const len = src.length;
    const out = [];
    if (len < MFLIMIT) {
        emitLiterals(out, src, 0, len, 0);
        return Buffer.from(out);
    }

    const table = new Int32Array(HASH_SIZE).fill(-1);
    let anchor = 0;
    let ip = 0;
    const limit = len - MFLIMIT;

    while (ip < limit) {
        const v = (src[ip] | (src[ip + 1] << 8) | (src[ip + 2] << 16) | (src[ip + 3] << 24)) >>> 0;
        const h = (Math.imul(v, 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
        const candidate = table[h];
        table[h] = ip;

        const offset = candidate >= 0 ? ip - candidate : 0;
        if (
            candidate >= 0 &&
            offset > 0 &&
            offset <= 65535 &&
            src[candidate] === src[ip] &&
            src[candidate + 1] === src[ip + 1] &&
            src[candidate + 2] === src[ip + 2] &&
            src[candidate + 3] === src[ip + 3]
        ) {
            let matchLen = MIN_MATCH;
            while (ip + matchLen < len - 5 && src[candidate + matchLen] === src[ip + matchLen]) {
                matchLen += 1;
            }
            const litLen = ip - anchor;
            const mlenCode = matchLen - MIN_MATCH;
            out.push(((Math.min(litLen, 15) & 0x0f) << 4) | (Math.min(mlenCode, 15) & 0x0f));
            if (litLen >= 15) pushExtLen(out, litLen - 15);
            for (let i = anchor; i < ip; i += 1) out.push(src[i]);
            out.push(offset & 0xff, (offset >> 8) & 0xff);
            if (mlenCode >= 15) pushExtLen(out, mlenCode - 15);

            ip += matchLen;
            anchor = ip;
        } else {
            ip += 1;
        }
    }

    emitLiterals(out, src, anchor, len, 0);
    return Buffer.from(out);
}

const CHUNK_CANDIDATES = [8192, 4096, 2560, 2048, 1792, 1536, 1280, 1152, 1024];

function buildSectorChunks(baseAddr, sectorBytes, { allowLz4 = true, maxRawChunk = 8192 } = {}) {
    const chunks = [];
    let off = 0;
    while (off < sectorBytes.length) {
        const rem = sectorBytes.length - off;
        let chosen = null;
        if (allowLz4 && maxRawChunk >= KF_MAX_CHUNK_PAYLOAD) {
            for (const cLen of CHUNK_CANDIDATES) {
                if (cLen > maxRawChunk) continue;
                const tryLen = Math.min(rem, cLen) & ~3;
                if (tryLen < KF_MAX_CHUNK_PAYLOAD) continue;
                const comp = lz4CompressBlock(sectorBytes.subarray(off, off + tryLen));
                if (comp.length <= KF_MAX_CHUNK_PAYLOAD && comp.length < tryLen) {
                    chosen = { rawLen: tryLen, flags: KF_FLAG_LZ4, payload: comp };
                    break;
                }
            }
        }
        if (!chosen) {
            const rawLen = Math.min(rem, KF_MAX_CHUNK_PAYLOAD) & ~3;
            chosen = {
                rawLen,
                flags: 0,
                payload: Buffer.from(sectorBytes.subarray(off, off + rawLen))
            };
        }
        chunks.push({
            addr: (baseAddr + off) >>> 0,
            rawLen: chosen.rawLen,
            flags: chosen.flags,
            payload: chosen.payload
        });
        off += chosen.rawLen;
    }
    return chunks;
}

/**
 * Extract a flat Flash image starting at 0x08000000 from an ARM ELF32 or raw .bin file.
 * Uses PT_LOAD physical address (p_paddr / LMA), matching `arm-none-eabi-objcopy -O binary`.
 */
async function extractStm32F4FlashImage(filePath) {
    const raw = await fs.readFile(filePath);
    if (!raw.length) return { supported: false, reason: "empty-image" };

    const isElf = raw.length >= 52 && raw[0] === 0x7f && raw[1] === 0x45 && raw[2] === 0x4c && raw[3] === 0x46;
    if (!isElf) {
        const paddedLen = (raw.length + 3) & ~3;
        if (paddedLen > STM32F4_FLASH_MAX - STM32F4_FLASH_BASE) {
            return { supported: false, reason: "image-too-large" };
        }
        const image = Buffer.alloc(paddedLen, 0xff);
        raw.copy(image, 0);
        return { supported: true, image };
    }

    // Must be ELF32 little-endian
    if (raw[4] !== 1 || raw[5] !== 1) return { supported: false, reason: "unsupported-elf-class" };
    const phoff = raw.readUInt32LE(28);
    const phentsize = raw.readUInt16LE(42);
    const phnum = raw.readUInt16LE(44);
    if (!phoff || phentsize < 32 || !phnum || phoff + phentsize * phnum > raw.length) {
        return { supported: false, reason: "invalid-elf-phdr" };
    }

    const segments = [];
    let maxEnd = 0;
    for (let i = 0; i < phnum; i += 1) {
        const base = phoff + i * phentsize;
        const pType = raw.readUInt32LE(base);
        if (pType !== 1) continue; // PT_LOAD
        const pOffset = raw.readUInt32LE(base + 4);
        const pPaddr = raw.readUInt32LE(base + 12);
        const pFilesz = raw.readUInt32LE(base + 16);
        if (pFilesz === 0) continue;
        if (pOffset + pFilesz > raw.length) return { supported: false, reason: "truncated-elf-segment" };
        if (pPaddr < STM32F4_FLASH_BASE || pPaddr + pFilesz > STM32F4_FLASH_MAX) {
            return { supported: false, reason: `segment-outside-f4-flash:0x${pPaddr.toString(16)}` };
        }
        const relStart = pPaddr - STM32F4_FLASH_BASE;
        segments.push({ pOffset, relStart, pFilesz });
        if (relStart + pFilesz > maxEnd) maxEnd = relStart + pFilesz;
    }

    if (!segments.length || maxEnd === 0) return { supported: false, reason: "no-flash-segments" };
    const paddedLen = (maxEnd + 3) & ~3;
    const image = Buffer.alloc(paddedLen, 0xff);
    for (const seg of segments) {
        raw.copy(image, seg.relStart, seg.pOffset, seg.pOffset + seg.pFilesz);
    }
    return { supported: true, image };
}

function isStm32F4Target({ mcuCore = "", expectedChip = "", detectedChip = "" } = {}) {
    const hints = [mcuCore, expectedChip, detectedChip]
        .map((value) => (typeof value === "string" ? value : value?.chip || value?.name || ""))
        .filter(Boolean);
    if (!hints.length) return false;
    const joined = hints.join(" ");
    if (/stm32(?!f4)[a-z]\d|nrf5\d|rp2040|gd32|esp32/i.test(joined) && !/stm32f4/i.test(joined)) {
        return false;
    }
    return /stm32f4/i.test(joined);
}

/**
 * Attempt native 0x8A KittyFlash over an already-leased KittyLinkConnection.
 * Returns `{ used: false, reason }` if the target/receiver is ineligible so the caller
 * can fall back to OpenOCD seamlessly, or `{ used: true, ...stats }` on success.
 */
async function tryKittyFlash({
    target,
    elfPath,
    mcuCore = "",
    detectedChip = null,
    swdKhz = 10000,
    fullErase = false,
    syncErase = false,
    onProgress = null,
    assertActive = null
}) {
    if (!target?.connection || !Number.isInteger(target.slot) || !elfPath) {
        return { used: false, reason: "no-kittylink-target" };
    }
    if (!isStm32F4Target({ mcuCore, expectedChip: target.binding?.expectedChip || "", detectedChip })) {
        return { used: false, reason: "non-stm32f4" };
    }

    const extracted = await extractStm32F4FlashImage(elfPath);
    if (!extracted.supported) return { used: false, reason: extracted.reason };
    const img = extracted.image;

    let secCount = 0;
    let covered = 0;
    while (covered < img.length && secCount < KF_MAX_SECTORS) {
        covered += stm32f4SectorSize(secCount);
        secCount += 1;
    }
    if (img.length > covered) return { used: false, reason: "image-exceeds-2mb" };

    const { connection, slot } = target;
    let helloResp;
    try {
        helloResp = await connection.dap(slot, Buffer.from([KF_CMD, KF_OP_HELLO]), 3000);
    } catch {
        return { used: false, reason: "hello-failed" };
    }
    if (!helloResp || helloResp.length < 8 || helloResp[0] !== KF_CMD || helloResp[1] !== 0) {
        return { used: false, reason: "receiver-unsupported" };
    }

    const caps = helloResp[3];
    const allowLz4 = (caps & 0x01) !== 0;
    const maxRawChunk = helloResp.readUInt16LE(6) || 960;
    const hasDualBank = (caps & KF_CAP_DUAL_BANK) !== 0;
    const useAsyncErase = !syncErase && (caps & KF_CAP_ASYNC_ERASE) !== 0;
    if (secCount > 12 && !hasDualBank) {
        return { used: false, reason: "dual-bank-unsupported" };
    }

    const t0 = Date.now();
    assertActive?.();
    onProgress?.({ level: "info", message: `KittyFlash 0x8A: 扫描 ${secCount} 扇区硬件 CRC32...` });

    // Pre-compute host sector CRCs & LZ4 chunks while/before attach
    const hostSecCrc = new Uint32Array(secCount);
    const sectorChunks = [];
    for (let s = 0; s < secCount; s += 1) {
        const off = stm32f4SectorOffset(s);
        const sz = stm32f4SectorSize(s);
        const secBuf = Buffer.alloc(sz, 0xff);
        const copyLen = Math.min(Math.max(0, img.length - off), sz);
        if (copyLen > 0) img.copy(secBuf, 0, off, off + copyLen);
        hostSecCrc[s] = stm32HwCrc32(secBuf);

        const progLen = (copyLen + 3) & ~3;
        if (progLen > 0) {
            sectorChunks.push({
                sector: s,
                progLen,
                chunks: buildSectorChunks((STM32F4_FLASH_BASE + off) >>> 0, secBuf.subarray(0, progLen), {
                    allowLz4,
                    maxRawChunk
                })
            });
        }
    }

    const clampedSwdKhz = Math.max(100, Math.min(20000, Math.round(Number(swdKhz) || 10000)));
    const attachReq = Buffer.alloc(5);
    attachReq[0] = KF_CMD;
    attachReq[1] = KF_OP_ATTACH_LOAD;
    attachReq.writeUInt16LE(clampedSwdKhz, 2);
    attachReq[4] = secCount;
    const attachResp = await connection.dap(slot, attachReq, 8000);
    if (!attachResp || attachResp.length < 7 + secCount * 4 || attachResp[1] !== 0) {
        throw new Error(`KittyFlash ATTACH_LOAD failed (status=${attachResp?.[1] ?? "empty"})`);
    }
    const idcode = attachResp.readUInt32LE(2);

    let eraseMask = 0;
    let skipped = 0;
    for (let s = 0; s < secCount; s += 1) {
        const targetCrc = attachResp.readUInt32LE(7 + s * 4);
        if (fullErase || targetCrc !== hostSecCrc[s]) eraseMask = (eraseMask | (1 << s)) >>> 0;
        else skipped += 1;
    }

    if (eraseMask === 0) {
        await connection.dap(slot, Buffer.from([KF_CMD, KF_OP_FINISH_VERIFY, 1]), 5000);
        return {
            used: true,
            idcode,
            skipped,
            totalSectors: secCount,
            wireBytes: 0,
            packets: 0,
            elapsedMs: Date.now() - t0,
            crc32: 0,
            asyncErase: useAsyncErase,
            imageSize: img.length
        };
    }

    assertActive?.();
    const dirtyCount = secCount - skipped;
    onProgress?.({
        level: "info",
        message: `KittyFlash 0x8A: 跳过 ${skipped}/${secCount} 未变扇区，擦写 ${dirtyCount} 扇区...`
    });

    if (hasDualBank || useAsyncErase) {
        const eraseReq = Buffer.alloc(7);
        eraseReq[0] = KF_CMD;
        eraseReq[1] = KF_OP_ERASE_MASK32;
        eraseReq.writeUInt32LE(eraseMask >>> 0, 2);
        eraseReq[6] = useAsyncErase ? KF_ERASE_FLAG_ASYNC : 0;
        const eraseResp = await connection.dap(slot, eraseReq, useAsyncErase ? 8000 : 30000);
        if (!eraseResp || eraseResp.length < 6 || eraseResp[1] !== 0) {
            throw new Error(`KittyFlash ERASE_MASK32 failed (status=${eraseResp?.[1] ?? "empty"})`);
        }
        if (useAsyncErase) {
            // Poll non-blocking 0x8A 0x06 every 25ms so multi-sector erases (>1s) never hit
            // RadioLink's 1.0s per-command exchange budget.
            const pollDeadline = Date.now() + 30000;
            let eraseDone = false;
            while (Date.now() < pollDeadline) {
                await new Promise((resolve) => setTimeout(resolve, 25));
                assertActive?.();
                const pollResp = await connection.dap(slot, Buffer.from([KF_CMD, KF_OP_POLL_STATUS]), 5000);
                if (!pollResp || pollResp.length < 7 || pollResp[1] !== 0) {
                    throw new Error(`KittyFlash POLL_STATUS failed (status=${pollResp?.[1] ?? "empty"})`);
                }
                if (pollResp[2] === 0) {
                    eraseDone = true;
                    break;
                }
            }
            if (!eraseDone) {
                throw new Error("KittyFlash ERASE_MASK32 timed out waiting for idle");
            }
        }
    } else {
        const eraseReq = Buffer.alloc(4);
        eraseReq[0] = KF_CMD;
        eraseReq[1] = KF_OP_ERASE_MASK;
        eraseReq.writeUInt16LE(eraseMask & 0xffff, 2);
        const eraseResp = await connection.dap(slot, eraseReq, 30000);
        if (!eraseResp || eraseResp.length < 6 || eraseResp[1] !== 0) {
            throw new Error(`KittyFlash ERASE_MASK failed (status=${eraseResp?.[1] ?? "empty"})`);
        }
    }

    // Build WRITE_CHUNK packets + expected hardware CRC32
    let expectedCrc = 0xffffffff;
    const writePackets = [];
    let wireBytes = 0;
    let first = true;
    for (const item of sectorChunks) {
        if ((eraseMask & (1 << item.sector)) === 0) continue;
        const off = stm32f4SectorOffset(item.sector);
        const sz = stm32f4SectorSize(item.sector);
        const copyLen = Math.min(Math.max(0, img.length - off), sz);
        const secProgBuf = Buffer.alloc(item.progLen, 0xff);
        if (copyLen > 0) img.copy(secProgBuf, 0, off, off + copyLen);
        expectedCrc = stm32HwCrc32Update(expectedCrc, secProgBuf);

        for (const chunk of item.chunks) {
            const pkt = Buffer.allocUnsafe(11 + chunk.payload.length);
            pkt[0] = KF_CMD;
            pkt[1] = KF_OP_WRITE_CHUNK;
            pkt.writeUInt32LE(chunk.addr >>> 0, 2);
            pkt[6] = chunk.flags | (first ? KF_FLAG_RESET_CRC : 0);
            pkt.writeUInt16LE(chunk.rawLen, 7);
            pkt.writeUInt16LE(chunk.payload.length, 9);
            chunk.payload.copy(pkt, 11);
            wireBytes += pkt.length;
            writePackets.push(pkt);
            first = false;
        }
    }

    // 4-deep pipelined streaming
    const inFlight = [];
    let completed = 0;
    const reportEvery = Math.max(1, Math.floor(writePackets.length / 8));
    for (let i = 0; i < writePackets.length; i += 1) {
        assertActive?.();
        const timeoutMs = i === 0 && useAsyncErase ? 30000 : 12000;
        inFlight.push(connection.dap(slot, writePackets[i], timeoutMs));
        if (inFlight.length >= KF_PIPELINE_DEPTH) {
            const resp = await inFlight.shift();
            if (!resp || resp.length < 6 || resp[1] !== 0) {
                const detail = resp && resp.length >= 6 ? ` detail=0x${resp.readUInt32LE(2).toString(16)}` : "";
                throw new Error(`KittyFlash WRITE_CHUNK failed (status=${resp?.[1] ?? "empty"}${detail})`);
            }
            completed += 1;
            if (completed % reportEvery === 0 || completed === writePackets.length) {
                onProgress?.({
                    level: "info",
                    message: `KittyFlash 0x8A: 编程中 ${completed}/${writePackets.length} 包...`
                });
            }
        }
    }
    while (inFlight.length) {
        const resp = await inFlight.shift();
        if (!resp || resp.length < 6 || resp[1] !== 0) {
            const detail = resp && resp.length >= 6 ? ` detail=0x${resp.readUInt32LE(2).toString(16)}` : "";
            throw new Error(`KittyFlash WRITE_CHUNK tail failed (status=${resp?.[1] ?? "empty"}${detail})`);
        }
        completed += 1;
    }

    assertActive?.();
    const finishResp = await connection.dap(slot, Buffer.from([KF_CMD, KF_OP_FINISH_VERIFY, 1]), 12000);
    if (!finishResp || finishResp.length < 10 || finishResp[1] !== 0) {
        throw new Error(`KittyFlash FINISH_VERIFY failed (status=${finishResp?.[1] ?? "empty"})`);
    }
    const gotCrc = finishResp.readUInt32LE(2);
    if (gotCrc !== expectedCrc) {
        throw new Error(
            `KittyFlash HW CRC32 mismatch: got 0x${gotCrc.toString(16).padStart(8, "0")}, expected 0x${expectedCrc.toString(16).padStart(8, "0")}`
        );
    }

    return {
        used: true,
        idcode,
        skipped,
        totalSectors: secCount,
        wireBytes,
        packets: writePackets.length,
        elapsedMs: Date.now() - t0,
        crc32: gotCrc,
        asyncErase: useAsyncErase,
        imageSize: img.length
    };
}

module.exports = {
    STM32F4_FLASH_BASE,
    STM32F4_FLASH_MAX,
    KF_CMD,
    KF_OP_HELLO,
    KF_OP_ATTACH_LOAD,
    KF_OP_ERASE_MASK,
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
    buildSectorChunks,
    extractStm32F4FlashImage,
    isStm32F4Target,
    tryKittyFlash
};
