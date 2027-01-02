"use strict";

const { alignedReadChunks } = require("../sampling/streamReadPlan");

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [extra]
 * @returns {Error}
 */
function defaultSwdError(code, message, extra = {}) {
    return Object.assign(new Error(message), { code, retryable: false, ...extra });
}

// CMSIS-DAP command IDs
const DAP_CMD_CONNECT = 0x02;
const DAP_CMD_DISCONNECT = 0x03;
const DAP_CMD_TRANSFER_CONFIGURE = 0x04;
const DAP_CMD_TRANSFER = 0x05;
const DAP_CMD_WRITE_ABORT = 0x08;
const DAP_CMD_SWJ_CLOCK = 0x11;
const DAP_CMD_SWJ_SEQUENCE = 0x12;
const DAP_CMD_SWD_CONFIGURE = 0x13;

// CMSIS-DAP Transfer request flags
const REQ_AP = 0x01;
const REQ_READ = 0x02;
const REQ_A2 = 0x04;
const REQ_A3 = 0x08;

// DP registers
const DP_IDCODE_RD = REQ_READ | 0x00;
const DP_CTRL_STAT_WR = 0x00 | REQ_A2;
const DP_CTRL_STAT_RD = REQ_READ | REQ_A2;
const DP_SELECT_WR = 0x00 | REQ_A3;
const DP_RDBUFF_RD = REQ_READ | REQ_A3 | REQ_A2;

// MEM-AP registers (bank 0)
const AP_CSW_WR = REQ_AP | 0x00;
const AP_CSW_RD = REQ_AP | REQ_READ | 0x00;
const AP_TAR_WR = REQ_AP | REQ_A2;
const AP_DRW_WR = REQ_AP | REQ_A3 | REQ_A2;
const AP_DRW_RD = REQ_AP | REQ_READ | REQ_A3 | REQ_A2;

// ADIv5 CTRL/STAT & CSW bits
const CTRL_CDBGPWRUPREQ = 1 << 28;
const CTRL_CDBGPWRUPACK = 1 << 29;
const CTRL_CSYSPWRUPREQ = 1 << 30;
const CTRL_CSYSPWRUPACK = 1 << 31;
const CTRL_STICKYERR = 1 << 5;
const CSW_DEFAULT_BASE = 0x23000000;
const CSW_PROT_MASK = 0x3f000000;
const CSW_SIZE_MASK = 0x00000007;
const CSW_ADDRINC_MASK = 0x00000030;
const CSW_ADDRINC_SINGLE = 0x00000010;
const CSW_SIZE_8 = 0;
const CSW_SIZE_16 = 1;
const CSW_SIZE_32 = 2;

const MAX_TRANSFER_OPS = 255;
// ADIv5 SW-DP v2 targets (e.g. STM32H7) require trailing idle clocks after AP writes so back-to-back AP_TAR -> AP_DRW transfers do not corrupt ACK.
const DEFAULT_SWD_IDLE_CYCLES = 2;

function sizeToCswCode(size, createError = defaultSwdError) {
    if (size === 1) return CSW_SIZE_8;
    if (size === 2) return CSW_SIZE_16;
    if (size === 4) return CSW_SIZE_32;
    throw createError("SWD_INVALID_ARG", `Unsupported SWD transfer size: ${size}`);
}

/**
 * Normalizes arbitrary RAM/Flash ranges into sorted, non-overlapping 4-byte aligned word runs
 * that never bridge unread gaps and never cross ADIv5 1 KiB TAR auto-increment boundaries.
 * @param {Array<{ address: number, size: number }>} ranges
 * @param {number} maxRunWords
 */
function buildAlignedWordRuns(ranges, maxRunWords) {
    const rawRuns = [];
    for (const range of ranges) {
        const base = range.address >>> 0;
        const size = Number(range.size) || 0;
        if (size <= 0 || base + size > 0x100000000) {
            throw defaultSwdError("SWD_INVALID_ARG", "Memory read range exceeds 32-bit address space");
        }
        const start = Math.floor(base / 4) * 4;
        const limit = Math.min(0x100000000, Math.ceil((base + size) / 4) * 4);
        let addr = start;
        while (addr < limit) {
            const pageEnd = Math.floor(addr / 0x400) * 0x400 + 0x400;
            const segEnd = Math.min(limit, pageEnd);
            rawRuns.push({ addr, words: (segEnd - addr) / 4 });
            addr = segEnd;
        }
    }
    rawRuns.sort((a, b) => a.addr - b.addr || b.words - a.words);

    const merged = [];
    for (const run of rawRuns) {
        const prev = merged.at(-1);
        const runEnd = run.addr + run.words * 4;
        if (
            prev &&
            Math.floor(prev.addr / 0x400) === Math.floor(run.addr / 0x400) &&
            run.addr <= prev.addr + prev.words * 4
        ) {
            const prevEnd = prev.addr + prev.words * 4;
            if (runEnd > prevEnd) prev.words = (runEnd - prev.addr) / 4;
        } else {
            merged.push({ addr: run.addr, words: run.words });
        }
    }

    const bounded = [];
    const cap = Math.max(1, maxRunWords);
    for (const run of merged) {
        let done = 0;
        while (done < run.words) {
            const words = Math.min(run.words - done, cap);
            bounded.push({ addr: (run.addr + done * 4) >>> 0, words });
            done += words;
        }
    }
    return bounded;
}

/**
 * Slices exact bytes for `{ address, size }` out of sorted, non-overlapping aligned word runs.
 * @param {Array<{ addr: number, words: number }>} runs
 * @param {Buffer[]} buffers
 * @param {number} address
 * @param {number} size
 */
function sliceRangeFromRuns(runs, buffers, address, size, createError = defaultSwdError) {
    const out = Buffer.allocUnsafe(size);
    const targetStart = address >>> 0;
    const targetEnd = (targetStart + size) >>> 0;
    let lo = 0;
    let hi = runs.length - 1;
    let startIdx = 0;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const runEnd = (runs[mid].addr + runs[mid].words * 4) >>> 0;
        if (runEnd <= targetStart) {
            lo = mid + 1;
            startIdx = lo;
        } else {
            hi = mid - 1;
        }
    }
    let copied = 0;
    for (let i = startIdx; i < runs.length && copied < size; i++) {
        const runStart = runs[i].addr >>> 0;
        if (runStart >= targetEnd) break;
        const runEnd = (runStart + runs[i].words * 4) >>> 0;
        const overlapStart = Math.max(targetStart, runStart);
        const overlapEnd = Math.min(targetEnd, runEnd);
        if (overlapEnd <= overlapStart) continue;
        buffers[i].copy(out, overlapStart - targetStart, overlapStart - runStart, overlapEnd - runStart);
        copied += overlapEnd - overlapStart;
    }
    if (copied !== size) {
        throw createError("SWD_PROTOCOL", `Incomplete batched SWD slice at 0x${targetStart.toString(16)}`);
    }
    return out;
}

function buildTransferPacket(ops) {
    let bytes = 3;
    for (const op of ops) bytes += 1 + (op.value !== undefined ? 4 : 0);
    const pkt = Buffer.allocUnsafe(bytes);
    pkt[0] = DAP_CMD_TRANSFER;
    pkt[1] = 0; // DAP index
    pkt[2] = ops.length;
    let off = 3;
    for (const op of ops) {
        pkt[off++] = op.req & 0xff;
        if (op.value !== undefined) {
            pkt.writeUInt32LE(op.value >>> 0, off);
            off += 4;
        }
    }
    return pkt;
}

function parseTransferResponse(rsp, expectedCount, expectedReads, createError = defaultSwdError) {
    if (!rsp || rsp.length < 3 || rsp[0] !== DAP_CMD_TRANSFER) {
        throw createError("SWD_PROTOCOL", "Invalid CMSIS-DAP Transfer response");
    }
    const count = rsp[1];
    const resp = rsp[2];
    if (resp !== 0x01 || count !== expectedCount) {
        throw createError(
            "SWD_FAULT",
            `SWD transfer failed (count=${count}/${expectedCount}, resp=0x${resp.toString(16)})`,
            {
                swdResponse: resp,
                transferred: count
            }
        );
    }
    if (rsp.length < 3 + expectedReads * 4) {
        throw createError("SWD_PROTOCOL", "Truncated CMSIS-DAP Transfer read data");
    }
    const words = new Array(expectedReads);
    for (let i = 0; i < expectedReads; i++) words[i] = rsp.readUInt32LE(3 + i * 4);
    return words;
}

/**
 * Pure-JS ADIv5 SWD MEM-AP client over any CMSIS-DAP `dapExchange` transport.
 */
class CmsisDapSwd {
    /**
     * @param {{ dapExchange: (req: Buffer) => Promise<Buffer>, packetSize?: number }} transport
     * @param {{ idleCycles?: number, errorFactory?: (code: string, message: string, extra?: Record<string, any>) => Error }} [options]
     */
    constructor(transport, options = {}) {
        this.transport = transport;
        this._err = options.errorFactory || defaultSwdError;
        this.connected = false;
        this.dpidr = 0;
        this.cswBase = CSW_DEFAULT_BASE;
        this.idleCycles = Number.isInteger(options.idleCycles)
            ? Math.max(0, Math.min(255, options.idleCycles))
            : DEFAULT_SWD_IDLE_CYCLES;
        this._selectedAp = null;
        this._lastCsw = null;
    }

    invalidateCache() {
        this._selectedAp = null;
        this._lastCsw = null;
    }

    async _transfer(ops) {
        const expectedReads = ops.reduce((sum, op) => sum + ((op.req & REQ_READ) !== 0 ? 1 : 0), 0);
        const rsp = await this.transport.dapExchange(buildTransferPacket(ops));
        return parseTransferResponse(rsp, ops.length, expectedReads, this._err);
    }

    async _sendSwjSequence(bytes) {
        const buf = Buffer.allocUnsafe(2 + bytes.length);
        buf[0] = DAP_CMD_SWJ_SEQUENCE;
        buf[1] = (bytes.length * 8) & 0xff;
        bytes.copy(buf, 2);
        const rsp = await this.transport.dapExchange(buf);
        if (!rsp || rsp.length < 2 || rsp[0] !== DAP_CMD_SWJ_SEQUENCE || rsp[1] !== 0) {
            throw this._err("SWD_FAULT", "DAP_SWJ_Sequence failed");
        }
    }

    async clearStickyErrors() {
        const pkt = Buffer.from([DAP_CMD_WRITE_ABORT, 0x00, 0x1e, 0x00, 0x00, 0x00]);
        await this.transport.dapExchange(pkt).catch(() => {});
        this.invalidateCache();
    }

    /**
     * Connects SWD, reads DPIDR, powers up debug/system domains, and selects MEM-AP bank 0.
     * @param {number} [clockHz]
     * @param {number} [apIndex]
     */
    async connect(clockHz = 8000000, apIndex = 0) {
        this.invalidateCache();
        const connRsp = await this.transport.dapExchange(Buffer.from([DAP_CMD_CONNECT, 0x01]));
        if (!connRsp || connRsp.length < 2 || connRsp[0] !== DAP_CMD_CONNECT || connRsp[1] !== 0x01) {
            throw this._err("SWD_TARGET", "DAP_Connect(SWD) failed");
        }

        const clkPkt = Buffer.allocUnsafe(5);
        clkPkt[0] = DAP_CMD_SWJ_CLOCK;
        clkPkt.writeUInt32LE(Math.max(100000, Math.round(clockHz)) >>> 0, 1);
        await this.transport.dapExchange(clkPkt);
        await this.transport.dapExchange(Buffer.from([DAP_CMD_SWD_CONFIGURE, 0x00]));
        await this.transport.dapExchange(
            Buffer.from([DAP_CMD_TRANSFER_CONFIGURE, this.idleCycles & 0xff, 0x50, 0x00, 0x00, 0x00])
        );

        // Standard ADIv5 JTAG-to-SWD switch sequence.
        await this._sendSwjSequence(Buffer.alloc(7, 0xff));
        await this._sendSwjSequence(Buffer.from([0x9e, 0xe7]));
        await this._sendSwjSequence(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00]));

        const [dpidr] = await this._transfer([{ req: DP_IDCODE_RD }]);
        if (!dpidr || dpidr === 0xffffffff) {
            throw this._err("SWD_TARGET", `Invalid SWD DPIDR: 0x${(dpidr >>> 0).toString(16)}`);
        }
        this.dpidr = dpidr >>> 0;

        await this.clearStickyErrors();
        const reqMask = CTRL_CDBGPWRUPREQ | CTRL_CSYSPWRUPREQ;
        const ackMask = CTRL_CDBGPWRUPACK | CTRL_CSYSPWRUPACK;
        let powered = false;
        for (let attempt = 0; attempt < 10; attempt++) {
            const [ctrlStat] = await this._transfer([
                { req: DP_CTRL_STAT_WR, value: reqMask },
                { req: DP_CTRL_STAT_RD }
            ]);
            if ((ctrlStat & ackMask) === ackMask) {
                powered = true;
                break;
            }
        }
        if (!powered) {
            throw this._err("SWD_TARGET", "Target debug power-up (CDBGPWRUPACK/CSYSPWRUPACK) timed out");
        }

        await this._selectAp(apIndex);
        try {
            const [csw] = await this._transfer([{ req: AP_CSW_RD }]);
            const preserved = (csw & ~(CSW_SIZE_MASK | CSW_ADDRINC_MASK)) >>> 0;
            this.cswBase = (preserved & CSW_PROT_MASK) !== 0 ? preserved : CSW_DEFAULT_BASE;
        } catch {
            this.cswBase = CSW_DEFAULT_BASE;
        }
        this.connected = true;
        return { dpidr: this.dpidr, cswBase: this.cswBase };
    }

    async disconnect() {
        this.connected = false;
        this.invalidateCache();
        await this.transport.dapExchange(Buffer.from([DAP_CMD_DISCONNECT])).catch(() => {});
    }

    async _selectAp(apIndex) {
        const ap = (apIndex ?? 0) & 0xff;
        if (this._selectedAp === ap) return;
        await this._transfer([{ req: DP_SELECT_WR, value: (ap << 24) >>> 0 }]);
        this._selectedAp = ap;
        this._lastCsw = null;
    }

    _prefixOps(apIndex, size, autoInc) {
        const ap = (apIndex ?? 0) & 0xff;
        const csw = (this.cswBase | sizeToCswCode(size, this._err) | (autoInc ? CSW_ADDRINC_SINGLE : 0)) >>> 0;
        const ops = [];
        if (this._selectedAp !== ap) {
            ops.push({ req: DP_SELECT_WR, value: (ap << 24) >>> 0 });
        }
        if (this._selectedAp !== ap || this._lastCsw !== csw) {
            ops.push({ req: AP_CSW_WR, value: csw });
        }
        return { ap, csw, ops };
    }

    _commitPrefix(prefix) {
        this._selectedAp = prefix.ap;
        this._lastCsw = prefix.csw;
    }

    _maxTransferWords() {
        const packetSize = Math.max(64, this.transport.packetSize || 512);
        return Math.max(1, Math.min(MAX_TRANSFER_OPS - 3, Math.floor((packetSize - 3) / 4), packetSize - 18));
    }

    /**
     * Executes sorted, bounded 32-bit aligned word runs packed into as few DAP_Transfer packets as possible.
     * @param {Array<{ addr: number, words: number }>} runs
     * @param {number} apIndex
     */
    async _readWordRuns(runs, apIndex) {
        if (!runs.length) return [];
        const packetSize = Math.max(64, this.transport.packetSize || 512);
        const buffers = new Array(runs.length);
        let runIdx = 0;

        while (runIdx < runs.length) {
            const prefix = this._prefixOps(apIndex, 4, true);
            const ops = [...prefix.ops];
            let reqBytes = 3 + prefix.ops.length * 5;
            let rspBytes = 3;
            const batchIndices = [];

            while (runIdx < runs.length) {
                const run = runs[runIdx];
                const addOps = 1 + run.words;
                const addReq = 5 + run.words;
                const addRsp = run.words * 4;
                if (
                    batchIndices.length > 0 &&
                    (ops.length + addOps > MAX_TRANSFER_OPS ||
                        reqBytes + addReq > packetSize ||
                        rspBytes + addRsp > packetSize)
                ) {
                    break;
                }
                ops.push({ req: AP_TAR_WR, value: run.addr >>> 0 });
                for (let w = 0; w < run.words; w++) ops.push({ req: AP_DRW_RD });
                reqBytes += addReq;
                rspBytes += addRsp;
                batchIndices.push(runIdx);
                runIdx++;
            }

            let words;
            try {
                words = await this._transfer(ops);
                this._commitPrefix(prefix);
            } catch (error) {
                await this.clearStickyErrors();
                throw error;
            }

            let cursor = 0;
            for (const idx of batchIndices) {
                const count = runs[idx].words;
                const buf = Buffer.allocUnsafe(count * 4);
                for (let w = 0; w < count; w++) {
                    buf.writeUInt32LE(words[cursor++] >>> 0, w * 4);
                }
                buffers[idx] = buf;
            }
        }
        return buffers;
    }

    async _readAlignedWordBlock(address, wordCount, apIndex) {
        const size = wordCount * 4;
        const runs = buildAlignedWordRuns([{ address: address >>> 0, size }], this._maxTransferWords());
        const buffers = await this._readWordRuns(runs, apIndex);
        return buffers.length === 1 ? buffers[0] : Buffer.concat(buffers, size);
    }

    async _readSingleScalar(address, size, apIndex) {
        const prefix = this._prefixOps(apIndex, size, false);
        let word;
        try {
            [word] = await this._transfer([
                ...prefix.ops,
                { req: AP_TAR_WR, value: address >>> 0 },
                { req: AP_DRW_RD }
            ]);
            this._commitPrefix(prefix);
        } catch (error) {
            await this.clearStickyErrors();
            throw error;
        }
        const laneShift = (address & 3) * 8;
        const shifted = word >>> laneShift;
        const out = Buffer.allocUnsafe(size);
        if (size === 4) out.writeUInt32LE(word >>> 0, 0);
        else if (size === 2) out.writeUInt16LE(shifted & 0xffff, 0);
        else out[0] = shifted & 0xff;
        return out;
    }

    /**
     * Reads multiple arbitrary RAM/Flash ranges in order using minimal packed DAP_Transfer round trips.
     * Adjacent/overlapping 32-bit words are coalesced without bridging unread gaps.
     * @param {Array<{ address: number, size: number }>} ranges
     * @param {number} [apIndex]
     */
    async readRanges(ranges, apIndex = 0) {
        if (!Array.isArray(ranges) || !ranges.length) return [];
        for (const range of ranges) {
            if (
                !Number.isSafeInteger(range?.address) ||
                range.address < 0 ||
                !Number.isSafeInteger(range?.size) ||
                range.size < 1 ||
                range.address + range.size > 0x100000000
            ) {
                throw this._err("SWD_INVALID_ARG", "Invalid SWD memory read range");
            }
        }
        const runs = buildAlignedWordRuns(ranges, this._maxTransferWords());
        const buffers = await this._readWordRuns(runs, apIndex);
        return ranges.map((range) => sliceRangeFromRuns(runs, buffers, range.address, range.size, this._err));
    }

    /**
     * Reads multiple naturally aligned 1/2/4-byte items in exact request order and exact access width,
     * coalescing adjacent same-width runs within a 1 KiB TAR page and packing disjoint runs into minimal
     * DAP_Transfer packets with DP_CTRL_STAT.STICKYERR checking.
     * @param {Array<{ address: number, size: number }>} items
     * @param {number} [apIndex]
     */
    async readItems(items, apIndex = 0) {
        if (!Array.isArray(items) || !items.length) return [];
        const ap = (apIndex ?? 0) & 0xff;
        const normalized = items.map((item) => {
            const address = item?.address;
            const size = item?.size;
            if (
                !Number.isSafeInteger(address) ||
                address < 0 ||
                (size !== 1 && size !== 2 && size !== 4) ||
                address % size !== 0 ||
                address + size > 0x100000000
            ) {
                throw this._err("SWD_INVALID_ARG", "Invalid SWD item read range");
            }
            return { address: address >>> 0, size };
        });

        const packetSize = Math.max(64, this.transport.packetSize || 512);
        // Reserve room for up to 2 prefix writes (DP_SELECT + AP_CSW), 1 AP_TAR_WR, and 1 trailing DP_CTRL_STAT_RD.
        const maxRunLen = Math.max(
            1,
            Math.min(MAX_TRANSFER_OPS - 4, Math.floor((packetSize - 7) / 4), packetSize - 20)
        );
        const runs = [];
        for (let i = 0; i < normalized.length;) {
            const first = normalized[i];
            const page = (first.address & ~0x3ff) >>> 0;
            const group = [{ index: i, address: first.address, size: first.size }];
            i++;
            while (i < normalized.length && group.length < maxRunLen) {
                const prev = group[group.length - 1];
                const next = normalized[i];
                if (
                    next.size !== first.size ||
                    next.address !== (prev.address + prev.size) >>> 0 ||
                    (next.address & ~0x3ff) >>> 0 !== page
                ) {
                    break;
                }
                group.push({ index: i, address: next.address, size: next.size });
                i++;
            }
            runs.push({ size: first.size, baseAddr: first.address, items: group });
        }

        const out = new Array(normalized.length);
        let runIdx = 0;
        while (runIdx < runs.length) {
            const ops = [];
            let reqBytes = 3;
            let rspBytes = 3;
            let curAp = this._selectedAp;
            let curCsw = this._lastCsw;
            const packed = [];

            while (runIdx < runs.length) {
                const run = runs[runIdx];
                const autoInc = run.items.length > 1;
                const runCsw =
                    (this.cswBase | sizeToCswCode(run.size, this._err) | (autoInc ? CSW_ADDRINC_SINGLE : 0)) >>> 0;
                const prefixOps = [];
                if (curAp !== ap) prefixOps.push({ req: DP_SELECT_WR, value: (ap << 24) >>> 0 });
                if (curAp !== ap || curCsw !== runCsw) prefixOps.push({ req: AP_CSW_WR, value: runCsw });
                const addOps = prefixOps.length + 1 + run.items.length;
                const addReq = prefixOps.length * 5 + 5 + run.items.length;
                const addRsp = run.items.length * 4;
                // Reserve 1 op / 1 req byte / 4 rsp bytes for trailing DP_CTRL_STAT_RD.
                if (
                    packed.length > 0 &&
                    (ops.length + addOps + 1 > MAX_TRANSFER_OPS ||
                        reqBytes + addReq + 1 > packetSize ||
                        rspBytes + addRsp + 4 > packetSize)
                ) {
                    break;
                }
                ops.push(...prefixOps, { req: AP_TAR_WR, value: run.baseAddr });
                for (let k = 0; k < run.items.length; k++) ops.push({ req: AP_DRW_RD });
                reqBytes += addReq;
                rspBytes += addRsp;
                curAp = ap;
                curCsw = runCsw;
                packed.push(run);
                runIdx++;
            }

            ops.push({ req: DP_CTRL_STAT_RD });
            let words;
            try {
                words = await this._transfer(ops);
                const ctrlStat = words[words.length - 1];
                if ((ctrlStat & CTRL_STICKYERR) !== 0) {
                    await this.clearStickyErrors();
                    throw this._err("SWD_FAULT", "SWD read bus fault (STICKYERR)");
                }
                this._selectedAp = curAp;
                this._lastCsw = curCsw;
            } catch (error) {
                await this.clearStickyErrors();
                throw error;
            }

            let cursor = 0;
            for (const run of packed) {
                for (const entry of run.items) {
                    const word = words[cursor++] >>> 0;
                    const shifted = word >>> ((entry.address & 3) * 8);
                    const buf = Buffer.allocUnsafe(entry.size);
                    if (entry.size === 4) buf.writeUInt32LE(word, 0);
                    else if (entry.size === 2) buf.writeUInt16LE(shifted & 0xffff, 0);
                    else buf[0] = shifted & 0xff;
                    out[entry.index] = buf;
                }
            }
        }
        return out;
    }

    /**
     * Reads `size` bytes from target memory at `address` via MEM-AP.
     * @param {number} address
     * @param {number} size
     * @param {number} [apIndex]
     */
    async readMemory(address, size, apIndex = 0) {
        if (!Number.isSafeInteger(address) || address < 0 || !Number.isSafeInteger(size) || size < 1) {
            throw this._err("SWD_INVALID_ARG", "Invalid SWD memory read range");
        }
        if (address % 4 === 0 && size % 4 === 0) {
            return this._readAlignedWordBlock(address >>> 0, size / 4, apIndex);
        }
        const out = Buffer.allocUnsafe(size);
        for (const chunk of alignedReadChunks(address >>> 0, size, apIndex, 4)) {
            const bytes = await this._readSingleScalar(chunk.addr, chunk.size, apIndex);
            bytes.copy(out, chunk.offset);
        }
        return out;
    }

    async _writeSingleScalar(address, bytes, apIndex) {
        const size = bytes.length;
        const prefix = this._prefixOps(apIndex, size, false);
        let rawVal;
        if (size === 4) rawVal = bytes.readUInt32LE(0);
        else if (size === 2) rawVal = bytes.readUInt16LE(0);
        else rawVal = bytes[0];
        const laneVal = (rawVal << ((address & 3) * 8)) >>> 0;
        try {
            const [, ctrlStat] = await this._transfer([
                ...prefix.ops,
                { req: AP_TAR_WR, value: address >>> 0 },
                { req: AP_DRW_WR, value: laneVal },
                { req: DP_RDBUFF_RD },
                { req: DP_CTRL_STAT_RD }
            ]);
            this._commitPrefix(prefix);
            if ((ctrlStat & CTRL_STICKYERR) !== 0) {
                await this.clearStickyErrors();
                throw this._err("SWD_WRITE_FAILED", `SWD write bus fault at 0x${(address >>> 0).toString(16)}`, {
                    details: { address: address >>> 0, size }
                });
            }
        } catch (error) {
            await this.clearStickyErrors();
            throw error;
        }
    }

    /**
     * Writes `bytes` to target memory at `address` via MEM-AP using aligned 1/2/4-byte accesses.
     * @param {number} address
     * @param {Buffer | Uint8Array} data
     * @param {number} [apIndex]
     */
    async writeMemory(address, data, apIndex = 0) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
        if (!Number.isSafeInteger(address) || address < 0 || !buf.length) {
            throw this._err("SWD_INVALID_ARG", "Invalid SWD memory write range");
        }
        for (const chunk of alignedReadChunks(address >>> 0, buf.length, apIndex, 4)) {
            await this._writeSingleScalar(chunk.addr, buf.subarray(chunk.offset, chunk.offset + chunk.size), apIndex);
        }
    }
}

module.exports = {
    CmsisDapSwd,
    buildAlignedWordRuns,
    sliceRangeFromRuns,
    CSW_DEFAULT_BASE,
    DEFAULT_SWD_IDLE_CYCLES
};
