"use strict";

const { alignedReadChunks } = require("./xrdapPlan");
const { nearDapError } = require("./nearDapTransport");

// CMSIS-DAP command IDs
const DAP_CMD_CONNECT = 0x02;
const DAP_CMD_DISCONNECT = 0x03;
const DAP_CMD_TRANSFER_CONFIGURE = 0x04;
const DAP_CMD_TRANSFER = 0x05;
const DAP_CMD_TRANSFER_BLOCK = 0x06;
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
const CSW_SIZE_MASK = 0x00000007;
const CSW_ADDRINC_MASK = 0x00000030;
const CSW_ADDRINC_SINGLE = 0x00000010;
const CSW_SIZE_8 = 0;
const CSW_SIZE_16 = 1;
const CSW_SIZE_32 = 2;

const MAX_BLOCK_WORDS = 252; // 4 + 252 * 4 = 1012 <= 1024 B DAP_PACKET_SIZE (within 1 KiB TAR boundary)

function sizeToCswCode(size) {
    if (size === 1) return CSW_SIZE_8;
    if (size === 2) return CSW_SIZE_16;
    if (size === 4) return CSW_SIZE_32;
    throw nearDapError("NEARDAP_INVALID_ARG", `Unsupported SWD transfer size: ${size}`);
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

function parseTransferResponse(rsp, expectedCount, expectedReads) {
    if (!rsp || rsp.length < 3 || rsp[0] !== DAP_CMD_TRANSFER) {
        throw nearDapError("NEARDAP_PROTOCOL", "Invalid CMSIS-DAP Transfer response");
    }
    const count = rsp[1];
    const resp = rsp[2];
    if (resp !== 0x01 || count !== expectedCount) {
        throw nearDapError(
            "NEARDAP_SWD_FAULT",
            `SWD transfer failed (count=${count}/${expectedCount}, resp=0x${resp.toString(16)})`,
            {
                swdResponse: resp,
                transferred: count
            }
        );
    }
    if (rsp.length < 3 + expectedReads * 4) {
        throw nearDapError("NEARDAP_PROTOCOL", "Truncated CMSIS-DAP Transfer read data");
    }
    const words = new Array(expectedReads);
    for (let i = 0; i < expectedReads; i++) words[i] = rsp.readUInt32LE(3 + i * 4);
    return words;
}

/**
 * Pure-JS ADIv5 SWD MEM-AP engine over NearDapTransport CMSIS-DAP pass-through.
 */
class NearDapSwd {
    /**
     * @param {{ dapExchange: (req: Buffer) => Promise<Buffer>, packetSize?: number }} transport
     */
    constructor(transport) {
        this.transport = transport;
        this.connected = false;
        this.dpidr = 0;
        this.cswBase = CSW_DEFAULT_BASE;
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
        return parseTransferResponse(rsp, ops.length, expectedReads);
    }

    async _sendSwjSequence(bytes) {
        const buf = Buffer.allocUnsafe(2 + bytes.length);
        buf[0] = DAP_CMD_SWJ_SEQUENCE;
        buf[1] = (bytes.length * 8) & 0xff;
        bytes.copy(buf, 2);
        const rsp = await this.transport.dapExchange(buf);
        if (!rsp || rsp.length < 2 || rsp[0] !== DAP_CMD_SWJ_SEQUENCE || rsp[1] !== 0) {
            throw nearDapError("NEARDAP_SWD_FAULT", "DAP_SWJ_Sequence failed");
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
            throw nearDapError("NEARDAP_TARGET", "DAP_Connect(SWD) failed");
        }

        const clkPkt = Buffer.allocUnsafe(5);
        clkPkt[0] = DAP_CMD_SWJ_CLOCK;
        clkPkt.writeUInt32LE(Math.max(100000, Math.round(clockHz)) >>> 0, 1);
        await this.transport.dapExchange(clkPkt);
        await this.transport.dapExchange(Buffer.from([DAP_CMD_SWD_CONFIGURE, 0x00]));
        await this.transport.dapExchange(Buffer.from([DAP_CMD_TRANSFER_CONFIGURE, 0x00, 0x50, 0x00, 0x00, 0x00]));

        // Standard ADIv5 JTAG-to-SWD switch sequence.
        await this._sendSwjSequence(Buffer.alloc(7, 0xff));
        await this._sendSwjSequence(Buffer.from([0x9e, 0xe7]));
        await this._sendSwjSequence(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00]));

        const [dpidr] = await this._transfer([{ req: DP_IDCODE_RD }]);
        if (!dpidr || dpidr === 0xffffffff) {
            throw nearDapError("NEARDAP_TARGET", `Invalid SWD DPIDR: 0x${(dpidr >>> 0).toString(16)}`);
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
            throw nearDapError("NEARDAP_TARGET", "Target debug power-up (CDBGPWRUPACK/CSYSPWRUPACK) timed out");
        }

        await this._selectAp(apIndex);
        try {
            const [csw] = await this._transfer([{ req: AP_CSW_RD }]);
            const preserved = (csw & ~(CSW_SIZE_MASK | CSW_ADDRINC_MASK)) >>> 0;
            this.cswBase = preserved ? preserved : CSW_DEFAULT_BASE;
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

    async _ensureCsw(size, autoInc) {
        const csw = (this.cswBase | sizeToCswCode(size) | (autoInc ? CSW_ADDRINC_SINGLE : 0)) >>> 0;
        if (this._lastCsw === csw) return;
        await this._transfer([{ req: AP_CSW_WR, value: csw }]);
        this._lastCsw = csw;
    }

    async _readAlignedWordBlock(address, wordCount, apIndex) {
        await this._selectAp(apIndex);
        const maxWords = Math.max(
            1,
            Math.min(MAX_BLOCK_WORDS, Math.floor(((this.transport.packetSize || 512) - 4) / 4))
        );
        const out = Buffer.allocUnsafe(wordCount * 4);
        let done = 0;
        while (done < wordCount) {
            const addr = (address + done * 4) >>> 0;
            // ADIv5 TAR auto-increment wraps at 1 KiB boundaries.
            const toBoundary = (1024 - (addr & 0x3ff)) >>> 2;
            const n = Math.min(wordCount - done, maxWords, Math.max(1, toBoundary));
            await this._ensureCsw(4, n > 1);
            await this._transfer([{ req: AP_TAR_WR, value: addr }]);
            if (n === 1) {
                const [word] = await this._transfer([{ req: AP_DRW_RD }]);
                out.writeUInt32LE(word >>> 0, done * 4);
            } else {
                const req = Buffer.allocUnsafe(5);
                req[0] = DAP_CMD_TRANSFER_BLOCK;
                req[1] = 0;
                req.writeUInt16LE(n, 2);
                req[4] = AP_DRW_RD;
                const rsp = await this.transport.dapExchange(req);
                if (
                    !rsp ||
                    rsp.length < 4 + n * 4 ||
                    rsp[0] !== DAP_CMD_TRANSFER_BLOCK ||
                    rsp.readUInt16LE(1) !== n ||
                    rsp[3] !== 0x01
                ) {
                    await this.clearStickyErrors();
                    throw nearDapError("NEARDAP_SWD_FAULT", `SWD block read failed at 0x${addr.toString(16)}`);
                }
                rsp.copy(out, done * 4, 4, 4 + n * 4);
            }
            done += n;
        }
        return out;
    }

    async _readSingleScalar(address, size, apIndex) {
        await this._selectAp(apIndex);
        await this._ensureCsw(size, false);
        let word;
        try {
            [word] = await this._transfer([{ req: AP_TAR_WR, value: address >>> 0 }, { req: AP_DRW_RD }]);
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
     * Reads `size` bytes from target memory at `address` via MEM-AP.
     * @param {number} address
     * @param {number} size
     * @param {number} [apIndex]
     */
    async readMemory(address, size, apIndex = 0) {
        if (!Number.isSafeInteger(address) || address < 0 || !Number.isSafeInteger(size) || size < 1) {
            throw nearDapError("NEARDAP_INVALID_ARG", "Invalid SWD memory read range");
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
        await this._selectAp(apIndex);
        await this._ensureCsw(size, false);
        let rawVal;
        if (size === 4) rawVal = bytes.readUInt32LE(0);
        else if (size === 2) rawVal = bytes.readUInt16LE(0);
        else rawVal = bytes[0];
        const laneVal = (rawVal << ((address & 3) * 8)) >>> 0;
        try {
            const [, ctrlStat] = await this._transfer([
                { req: AP_TAR_WR, value: address >>> 0 },
                { req: AP_DRW_WR, value: laneVal },
                { req: DP_RDBUFF_RD },
                { req: DP_CTRL_STAT_RD }
            ]);
            if ((ctrlStat & CTRL_STICKYERR) !== 0) {
                await this.clearStickyErrors();
                throw nearDapError("NEARDAP_WRITE_FAILED", `SWD write bus fault at 0x${(address >>> 0).toString(16)}`, {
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
            throw nearDapError("NEARDAP_INVALID_ARG", "Invalid SWD memory write range");
        }
        for (const chunk of alignedReadChunks(address >>> 0, buf.length, apIndex, 4)) {
            await this._writeSingleScalar(chunk.addr, buf.subarray(chunk.offset, chunk.offset + chunk.size), apIndex);
        }
    }
}

module.exports = { NearDapSwd, CSW_DEFAULT_BASE };
