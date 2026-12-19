"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { waitFor } = require("./helpers/wait");
const {
    BIN_CMD_DAP_SLE,
    BIN_CMD_DAP_WIRED,
    BIN_CMD_EXIT_BIN,
    BIN_CMD_IDENTIFY,
    BIN_CMD_NEW_SESSION,
    BIN_CMD_PING,
    BIN_CMD_REBOOT,
    BIN_CMD_SCAN,
    BIN_CMD_SET_INTV,
    BIN_CMD_SET_MODE,
    BIN_CMD_STREAM_CTRL_SLE,
    BIN_CMD_STREAM_CTRL_WIRED,
    BIN_CMD_STREAM_DATA,
    BIN_CMD_STREAM_HOST_CTRL,
    BIN_CMD_TRANSFER_ABORT,
    BIN_HOST_STATS_PAYLOAD_SIZE,
    BIN_MODE_IDLE,
    BIN_MODE_SLE,
    BIN_MODE_WIRED,
    BIN_PROTO_VERSION,
    BIN_SCAN_ENTRY_SIZE,
    BIN_SESSION_FLAG_SLE_RX_DMA,
    BIN_SESSION_FLAG_WIRED,
    BIN_SESSION_PROFILE_FLASH,
    BIN_STATUS_CRC_ERR,
    BIN_STATUS_OK,
    BIN_STATUS_PARAM_ERR,
    BIN_STATUS_PAYLOAD_SIZE,
    FW_FEAT_BIN_SELF_RECOVERY,
    FW_FEAT_HIGH_RATE_STOP_SAFE,
    FW_FEAT_SESSION_PROFILE,
    FW_FEAT_SLE_RX_DMA,
    FW_FEAT_SLE_RX_DMA_ACTIVE,
    FW_FEAT_STREAM_AUTO_RATE,
    FW_FEAT_STREAM_MEM_BATCH,
    FW_FEAT_STREAM_MEM_OP,
    FW_FEAT_WIRED_SESSION_PAUSE,
    STREAM_BATCH_FLAG_DELTA_TS,
    STREAM_BATCH_FLAG_FAULT_ISOLATED,
    STREAM_BATCH_FLAG_FAULT_MASK,
    STREAM_BATCH_FLAG_FINAL,
    STREAM_BATCH_FLAG_OVERRUN,
    STREAM_BATCH_FLAG_RING_DROP,
    STREAM_BATCH_FLAG_SWD_ERR,
    STREAM_BATCH_HDR_SIZE,
    STREAM_FLAG_AUTO_ATTACH,
    STREAM_FLAG_AUTO_MAX_RATE,
    STREAM_FLAG_ISOLATE_FAULT,
    STREAM_FLAG_SKIP_SWD_ERR,
    STREAM_MEM_OP_EXPECT,
    STREAM_MEM_OP_READ,
    STREAM_MEM_OP_RSP_SIZE,
    STREAM_MEM_OP_WRITE,
    STREAM_PROTO_VERSION,
    STREAM_START_RSP_SIZE,
    STREAM_STATS_RSP_SIZE,
    STREAM_STATUS_PARAM_ERR,
    STREAM_STATUS_SWD_FAIL,
    STREAM_STATUS_VALUE_MISMATCH,
    STREAM_SUBCMD_MEM_OP,
    STREAM_SUBCMD_MEM_OP_BATCH,
    STREAM_SUBCMD_START,
    STREAM_SUBCMD_STATS,
    STREAM_SUBCMD_STOP,
    BinFrameParser,
    encodeBinFrame
} = require("../src/nearDapProtocol");
const {
    Win32SerialPort,
    LinuxSerialPort,
    normalizeSerialPortName,
    validateSerialPort,
    win32DevicePath,
    linuxDevicePath
} = require("../src/hardware/serialTransport");
const { NearDapTransport, isIdempotentStreamCtrl, isIdempotentDapCmd } = require("../src/nearDapTransport");
const { CmsisDapSwd } = require("../src/hardware/cmsisDapSwd");
const { NearDapSamplingSession } = require("../src/nearDapSession");

/**
 * In-memory full-duplex WS63 Near-DAP simulator supporting AT upgrade, binary framing,
 * autonomous timer streaming batches, and Cortex-M SWD MEM-AP memory reads/writes.
 */
class FakeNearDapDevice {
    constructor(options = {}) {
        this.binaryMode = options.startInBinary === true;
        this.exitStatus = options.exitStatus ?? BIN_STATUS_OK;
        this.protoVer = options.protoVer ?? BIN_PROTO_VERSION;
        this.maxStreamVars = options.maxStreamVars ?? 48;
        this.features = options.features ?? 0;
        this.fwVersion = options.fwVersion || [0, 4, 0];
        this.gitSha = options.gitSha || "1b1e152";
        this.sleRssi = options.sleRssi ?? -30;
        this.recommendedPipeline = options.recommendedPipeline ?? 1;
        this.faultedVarMask = options.faultedVarMask ?? 0n;
        this.tempHostActive = false;
        this.savedActiveRole = null;
        this.sessionProfile = 0;
        this.rejectWiredSessionFlag = options.rejectWiredSessionFlag === true;
        this.failInlineMemOpStatus = options.failInlineMemOpStatus ?? 0;
        this.failInlineWriteOnAddr = options.failInlineWriteOnAddr ?? null;
        this.failInlineBatchReadbackOnAddr = options.failInlineBatchReadbackOnAddr ?? null;
        this.rejectBatchAsLegacy = options.rejectBatchAsLegacy === true;
        this.inlineBatchCalls = [];
        this.pushFinalOnStop = options.pushFinalOnStop !== false;
        this.stopSamplesCaptured = options.stopSamplesCaptured ?? 102;
        this.stopBatchesSent = options.stopBatchesSent ?? 0;
        this.ctrlStatOverride = options.ctrlStatOverride ?? null;
        this.dapTransferCalls = 0;
        this.lastErrVarIdx = options.lastErrVarIdx ?? 0xff;
        this.lastErrAck = options.lastErrAck ?? 0;
        this.dropFirstAtQueries = options.dropFirstAtQueries ?? 0;
        this.scanTargets = options.scanTargets || [];
        this.identifyCalls = [];
        this.rebootCalls = 0;
        this.streamStopCount = 0;
        this.dropStreamStop = options.dropStreamStop === true;
        this.dapDisconnectSeen = false;
        this.streamStatsCount = 0;
        this.pingCount = 0;
        this.inlineMemOps = [];
        this.swdReadsSeen = [];
        this.streamSupported = options.streamSupported !== false;
        this.wireless = options.wireless !== false;
        this.boardMode = options.boardMode ?? (this.wireless ? BIN_MODE_SLE : BIN_MODE_WIRED);
        this.linkState = options.linkState ?? 5; // READY
        this.modeChanges = [];
        this.txPhy = options.txPhy ?? 2; // 4M
        this.connInterval = options.connInterval ?? 0x0c;
        this.baudrate = this.binaryMode ? 2000000 : 115200;
        this.dpidr = options.dpidr ?? 0x6ba02477;
        this.crcErrNextDap = options.crcErrNextDap ?? 0;
        this.dapSeqsSeen = [];
        this.streamStartCountsSeen = [];
        this.newSessionNonces = [];
        this.abortsSeen = [];
        this.memory = new Map();
        // Default STM32H7 Cortex-M7 CPUID & running DHCSR
        this.writeWord(0xe000ed00, 0x411fc271);
        this.writeWord(0xe000edf0, 0x00000001);
        this.writeWord(0xe000ed28, 0x00000000); // CFSR
        this.writeWord(0xe000ed2c, 0x00000000); // HFSR
        this.writeWord(0x20000000, 100);
        this.writeWord(0x20000004, 200);
        this.writeWord(0x40020000, 0x12345678); // peripheral reg

        this.tar = 0;
        this.csw = options.initialCsw ?? 0x23000002;
        this.faultAddresses = new Set(options.faultAddresses || []);
        this.sessionId = 0;
        this.streamConfig = null;
        this.streamSeq = 0;
        this.rxChunks = [];
        this.rxWaiters = [];
        this.parser = new BinFrameParser();
        this.atBuf = "";
        this.closed = false;
        this.commandsSeen = [];
        this.transferConfigIdleCycles = [];
        this.transientInlineReadFails = options.transientInlineReadFails ?? 0;
        this.exitBinSeen = false;
    }

    writeWord(addr, val) {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(val >>> 0, 0);
        for (let i = 0; i < 4; i++) this.memory.set((addr + i) >>> 0, b[i]);
    }

    readWord(addr) {
        const b = Buffer.alloc(4);
        for (let i = 0; i < 4; i++) b[i] = this.memory.get((addr + i) >>> 0) ?? 0;
        return b.readUInt32LE(0);
    }

    enqueueRx(buf) {
        if (this.closed) return;
        const copy = Buffer.from(buf);
        if (this.rxWaiters.length) {
            this.rxWaiters.shift()(copy);
        } else {
            this.rxChunks.push(copy);
        }
    }

    buildStatusPayload() {
        const p = Buffer.alloc(BIN_STATUS_PAYLOAD_SIZE);
        p[0] = this.protoVer;
        p[1] = 0x47 | (this.streamSupported ? 0x80 : 0);
        p.writeUInt16LE(1024, 2);
        p.writeUInt32LE(this.baudrate, 4);
        p[8] = this.boardMode;
        p[9] = this.boardMode === BIN_MODE_SLE ? 1 : 0;
        p[10] = this.linkState;
        p[11] = this.txPhy;
        p[12] = 10;
        p.writeUInt16LE(this.connInterval, 13);
        p.writeUInt16LE(1500, 15);
        Buffer.from("E2BB006329A6", "hex").copy(p, 17);
        Buffer.from("E2826BF1714E", "hex").copy(p, 23);
        p[35] = this.fwVersion[0] || 0;
        p[36] = this.fwVersion[1] || 0;
        p[37] = this.fwVersion[2] || 0;
        p[38] = this.maxStreamVars;
        p[39] = this.wireless ? 2 : 1;
        p.writeInt8(this.sleRssi, 40);
        p.writeUInt16LE(this.features, 41);
        p[43] = 0;
        p.writeInt8(0, 44);
        Buffer.from(this.gitSha, "ascii").copy(p, 45, 0, Math.min(8, this.gitSha.length));
        p[53] = this.recommendedPipeline;
        return p;
    }

    pushStreamBatch(
        sampleCount,
        startIdx,
        baseTsUs,
        {
            final = false,
            overrun = false,
            swdErr = false,
            ringDrop = false,
            faultIsolated = false,
            hasMask = faultIsolated
        } = {}
    ) {
        const cfg = this.streamConfig;
        if (!cfg) return;
        const delta = (cfg.flags & 1) !== 0;
        const recBytes = (delta ? 2 : 4) + cfg.vars.reduce((s, v) => s + v.size, 0);
        const payload = Buffer.alloc(STREAM_BATCH_HDR_SIZE + sampleCount * recBytes + (hasMask ? 10 : 0));
        if (hasMask) {
            payload.writeBigUInt64LE(this.faultedVarMask, payload.length - 10);
            payload[payload.length - 2] = this.lastErrVarIdx;
            payload[payload.length - 1] = this.lastErrAck;
        }
        payload[0] = STREAM_PROTO_VERSION;
        payload[1] =
            (delta ? STREAM_BATCH_FLAG_DELTA_TS : 0) |
            (final ? STREAM_BATCH_FLAG_FINAL : 0) |
            (overrun ? STREAM_BATCH_FLAG_OVERRUN : 0) |
            (swdErr ? STREAM_BATCH_FLAG_SWD_ERR : 0) |
            (ringDrop ? STREAM_BATCH_FLAG_RING_DROP : 0) |
            (faultIsolated ? STREAM_BATCH_FLAG_FAULT_ISOLATED : 0) |
            (hasMask ? STREAM_BATCH_FLAG_FAULT_MASK : 0);
        payload.writeUInt16LE(this.sessionId, 2);
        payload.writeUInt32LE(this.streamSeq++, 4);
        payload.writeUInt32LE(startIdx, 8);
        payload.writeBigUInt64LE(baseTsUs, 12);
        payload.writeUInt16LE(sampleCount, 20);
        payload[22] = recBytes;
        payload[23] = cfg.vars.length;
        const effectiveRateHz = cfg.rateHz || 25000;
        const stepUs = Math.max(20, Math.round(1000000 / effectiveRateHz));
        let off = STREAM_BATCH_HDR_SIZE;
        for (let i = 0; i < sampleCount; i++) {
            if (delta) {
                payload.writeUInt16LE(i === 0 ? 0 : stepUs, off);
                off += 2;
            } else {
                payload.writeUInt32LE(Number((baseTsUs + BigInt(i * stepUs)) & 0xffffffffn), off);
                off += 4;
            }
            for (const v of cfg.vars) {
                for (let b = 0; b < v.size; b++) {
                    payload[off++] = this.memory.get((v.addr + b) >>> 0) ?? 0;
                }
            }
        }
        this.enqueueRx(encodeBinFrame(BIN_CMD_STREAM_DATA, this.streamSeq & 0xffff, payload, 0, 1360));
    }

    _handleDap(req) {
        const cmd = req[0];
        if (cmd === 0x02) return Buffer.from([0x02, 0x01]);
        if (cmd === 0x03) {
            this.dapDisconnectSeen = true;
            return Buffer.from([0x03, 0x00]);
        }
        if (cmd === 0x04) {
            this.transferConfigIdleCycles.push(req[1]);
            return Buffer.from([cmd, 0x00]);
        }
        if ([0x08, 0x11, 0x12, 0x13].includes(cmd)) return Buffer.from([cmd, 0x00]);
        if (cmd === 0x05) {
            this.dapTransferCalls++;
            const count = req[2];
            let idx = 3;
            const reads = [];
            for (let i = 0; i < count; i++) {
                const op = req[idx++];
                const isAp = (op & 0x01) !== 0;
                const isRead = (op & 0x02) !== 0;
                const reg = op & 0x0c;
                if (!isRead) {
                    const val = req.readUInt32LE(idx);
                    idx += 4;
                    if (!isAp && reg === 0x04) {
                        // CTRL/STAT
                    } else if (isAp && reg === 0x00) {
                        this.csw = val;
                    } else if (isAp && reg === 0x04) {
                        this.tar = val >>> 0;
                    } else if (isAp && reg === 0x0c) {
                        const szCode = this.csw & 7;
                        const lane = (this.tar & 3) * 8;
                        const raw = val >>> lane;
                        if (szCode === 2) this.writeWord(this.tar, val);
                        else if (szCode === 1) {
                            this.memory.set(this.tar, raw & 0xff);
                            this.memory.set((this.tar + 1) >>> 0, (raw >>> 8) & 0xff);
                        } else {
                            this.memory.set(this.tar, raw & 0xff);
                        }
                        // Reflect DHCSR C_HALT into S_HALT and AIRCR SYSRESETREQ into S_RESET_ST
                        if (this.tar === 0xe000edf0) {
                            const halt = (val & 2) !== 0;
                            this.writeWord(0xe000edf0, (halt ? 1 << 17 : 0) | (1 << 16) | 1);
                        } else if (this.tar === 0xe000ed0c && (val & 4) !== 0) {
                            this.writeWord(0xe000edf0, (1 << 25) | 1);
                        }
                    }
                } else {
                    if (!isAp && reg === 0x00) reads.push(this.dpidr);
                    else if (!isAp && reg === 0x04) reads.push(this.ctrlStatOverride ?? 0xf0000000);
                    else if (!isAp && reg === 0x0c) reads.push(0);
                    else if (isAp && reg === 0x00) reads.push(this.csw);
                    else if (isAp && reg === 0x0c) {
                        this.swdReadsSeen.push(this.tar >>> 0);
                        if (this.faultAddresses.has(this.tar >>> 0)) {
                            return Buffer.from([0x05, i, 0x04]);
                        }
                        const szCode = this.csw & 7;
                        const aligned = this.tar & ~3;
                        const word = this.readWord(aligned);
                        reads.push(szCode === 2 ? this.readWord(this.tar) : word);
                        if ((this.csw & 0x30) === 0x10) {
                            this.tar = (this.tar + (1 << Math.min(2, szCode))) >>> 0;
                        }
                    } else {
                        reads.push(0);
                    }
                }
            }
            const rsp = Buffer.alloc(3 + reads.length * 4);
            rsp[0] = 0x05;
            rsp[1] = count;
            rsp[2] = 0x01;
            for (let i = 0; i < reads.length; i++) rsp.writeUInt32LE(reads[i] >>> 0, 3 + i * 4);
            return rsp;
        }
        if (cmd === 0x06) {
            const count = req.readUInt16LE(2);
            const rsp = Buffer.alloc(4 + count * 4);
            rsp[0] = 0x06;
            rsp.writeUInt16LE(count, 1);
            rsp[3] = 0x01;
            for (let i = 0; i < count; i++) {
                rsp.writeUInt32LE(this.readWord((this.tar + i * 4) >>> 0), 4 + i * 4);
            }
            this.tar = (this.tar + count * 4) >>> 0;
            return rsp;
        }
        return Buffer.from([cmd, 0xff]);
    }

    _handleStreamCtrl(payload) {
        const sub = payload[0];
        if (sub === STREAM_SUBCMD_START) {
            const flags = payload[2];
            const varCount = payload[3];
            this.streamStartCountsSeen.push(varCount);
            if (varCount === 0 || varCount > this.maxStreamVars) {
                const errRsp = Buffer.alloc(STREAM_START_RSP_SIZE);
                errRsp[0] = STREAM_SUBCMD_START;
                errRsp[1] = STREAM_STATUS_PARAM_ERR;
                return errRsp;
            }
            this.sessionId++;
            this.streamSeq = 0;
            const rateHz = payload.readUInt32LE(4);
            const swdClockHz = payload.readUInt32LE(8);
            const keepaliveMs = payload.readUInt16LE(18);
            const vars = [];
            for (let i = 0; i < varCount; i++) {
                vars.push({
                    addr: payload.readUInt32LE(24 + i * 8),
                    size: payload[24 + i * 8 + 4]
                });
            }
            this.streamConfig = { flags, rateHz, swdClockHz, keepaliveMs, vars };
            const rsp = Buffer.alloc(STREAM_START_RSP_SIZE);
            rsp[0] = STREAM_SUBCMD_START;
            rsp[1] = 0;
            rsp[2] = (flags & 1 ? 2 : 4) + vars.reduce((s, v) => s + v.size, 0);
            rsp.writeUInt16LE(10, 4);
            rsp.writeUInt16LE(1200, 6);
            rsp.writeUInt16LE(this.sessionId, 8);
            rsp.writeUInt32LE(this.dpidr, 12);
            rsp.writeUInt32LE(40000000, 16);
            const effectiveRateHz = rateHz || 25000;
            rsp.writeUInt32LE(Math.round(40000000 / effectiveRateHz), 20);
            rsp.writeUInt32LE(effectiveRateHz * 1000, 24);
            rsp.writeUInt32LE(this.csw, 28);
            return rsp;
        }
        if (sub === STREAM_SUBCMD_STOP) {
            this.streamStopCount++;
            if (this.dropStreamStop) return null;
            if (this.streamConfig && this.pushFinalOnStop) {
                this.pushStreamBatch(2, 100, 2000000n, { final: true });
            }
            this.streamConfig = null;
            const rsp = Buffer.alloc(STREAM_STATS_RSP_SIZE);
            rsp[0] = STREAM_SUBCMD_STOP;
            rsp[1] = 0;
            rsp.writeUInt16LE(this.sessionId, 4);
            rsp[6] = this.lastErrVarIdx;
            rsp[7] = this.lastErrAck;
            rsp.writeUInt32LE(this.stopSamplesCaptured, 8);
            rsp.writeUInt32LE(this.stopBatchesSent, 20);
            rsp.writeUInt32LE(17, 40);
            return rsp;
        }
        if (sub === STREAM_SUBCMD_STATS) {
            this.streamStatsCount++;
            const rsp = Buffer.alloc(this.faultedVarMask !== 0n ? STREAM_STATS_RSP_SIZE + 32 : STREAM_STATS_RSP_SIZE);
            rsp[0] = STREAM_SUBCMD_STATS;
            rsp[1] = 0;
            rsp[2] = this.streamConfig ? 1 : 0;
            rsp.writeUInt16LE(this.sessionId, 4);
            rsp[6] = this.lastErrVarIdx;
            rsp[7] = this.lastErrAck;
            rsp.writeUInt32LE(18, 40);
            if (this.faultedVarMask !== 0n) {
                rsp.write("STG2", 64, "ascii");
                rsp.writeBigUInt64LE(this.faultedVarMask, 88);
            }
            return rsp;
        }
        if (sub === STREAM_SUBCMD_MEM_OP) {
            const op = payload[1];
            const size = payload[2];
            const apIndex = payload[3];
            const addr = payload.readUInt32LE(4);
            const value = payload.readUInt32LE(8);
            this.inlineMemOps.push({ op, size, apIndex, addr, value });
            const rsp = Buffer.alloc(STREAM_MEM_OP_RSP_SIZE);
            rsp[0] = STREAM_SUBCMD_MEM_OP;
            rsp[2] = size;
            rsp.writeUInt32LE(addr >>> 0, 4);
            if (this.failInlineMemOpStatus) {
                rsp[1] = this.failInlineMemOpStatus;
                rsp[3] = 0;
                return rsp;
            }
            if (op === STREAM_MEM_OP_WRITE && this.failInlineWriteOnAddr === addr) {
                rsp[1] = STREAM_STATUS_SWD_FAIL;
                rsp[3] = 4;
                return rsp;
            }
            if (op === STREAM_MEM_OP_READ) {
                if (this.transientInlineReadFails > 0) {
                    this.transientInlineReadFails--;
                    rsp[1] = STREAM_STATUS_SWD_FAIL;
                    rsp[3] = 6;
                    return rsp;
                }
                const raw = Buffer.alloc(4);
                for (let i = 0; i < size; i++) raw[i] = this.memory.get((addr + i) >>> 0) ?? 0;
                rsp[1] = 0;
                rsp[3] = 1;
                rsp.writeUInt32LE(raw.readUInt32LE(0), 8);
                return rsp;
            }
            if (op === STREAM_MEM_OP_WRITE) {
                const raw = Buffer.alloc(4);
                raw.writeUInt32LE(value >>> 0, 0);
                for (let i = 0; i < size; i++) this.memory.set((addr + i) >>> 0, raw[i]);
                rsp[1] = 0;
                rsp[3] = 1;
                rsp.writeUInt32LE(value >>> 0, 8);
                return rsp;
            }
        }
        if (sub === STREAM_SUBCMD_MEM_OP_BATCH) {
            if (this.rejectBatchAsLegacy || (this.features & FW_FEAT_STREAM_MEM_BATCH) === 0) {
                return Buffer.from([STREAM_SUBCMD_MEM_OP_BATCH, STREAM_STATUS_PARAM_ERR]);
            }
            const count = payload[1];
            const apIndex = payload[2];
            const entries = [];
            for (let i = 0; i < count; i++) {
                const off = 4 + i * 10;
                entries.push({
                    op: payload[off],
                    size: payload[off + 1],
                    addr: payload.readUInt32LE(off + 2),
                    value: payload.readUInt32LE(off + 6)
                });
            }
            this.inlineBatchCalls.push({ apIndex, entries });
            const values = [];
            let status = 0;
            let lastAck = 1;
            let sawWrite = false;
            for (const entry of entries) {
                const readVal = () => {
                    const raw = Buffer.alloc(4);
                    for (let b = 0; b < entry.size; b++) raw[b] = this.memory.get((entry.addr + b) >>> 0) ?? 0;
                    return raw.readUInt32LE(0);
                };
                if (entry.op === STREAM_MEM_OP_READ) {
                    if (
                        this.faultAddresses.has(entry.addr >>> 0) ||
                        (sawWrite && this.failInlineBatchReadbackOnAddr === entry.addr)
                    ) {
                        status = STREAM_STATUS_SWD_FAIL;
                        lastAck = 4;
                        break;
                    }
                    values.push(readVal());
                } else if (entry.op === STREAM_MEM_OP_EXPECT) {
                    if (this.faultAddresses.has(entry.addr >>> 0)) {
                        status = STREAM_STATUS_SWD_FAIL;
                        lastAck = 4;
                        break;
                    }
                    const actual = readVal();
                    values.push(actual);
                    if (actual !== entry.value >>> 0) {
                        status = STREAM_STATUS_VALUE_MISMATCH;
                        lastAck = 1;
                        break;
                    }
                } else if (entry.op === STREAM_MEM_OP_WRITE) {
                    if (this.faultAddresses.has(entry.addr >>> 0) || this.failInlineWriteOnAddr === entry.addr) {
                        status = STREAM_STATUS_SWD_FAIL;
                        lastAck = 4;
                        break;
                    }
                    const raw = Buffer.alloc(4);
                    raw.writeUInt32LE(entry.value >>> 0, 0);
                    for (let b = 0; b < entry.size; b++) this.memory.set((entry.addr + b) >>> 0, raw[b]);
                    sawWrite = true;
                    values.push(entry.value >>> 0);
                }
            }
            const rsp = Buffer.alloc(4 + values.length * 4);
            rsp[0] = STREAM_SUBCMD_MEM_OP_BATCH;
            rsp[1] = status;
            rsp[2] = values.length;
            rsp[3] = lastAck;
            for (let i = 0; i < values.length; i++) rsp.writeUInt32LE(values[i] >>> 0, 4 + i * 4);
            return rsp;
        }
        return Buffer.from([sub, 1]);
    }

    createPort(clock = null) {
        const self = this;
        let lineBuf = "";
        return {
            port: "COM17",
            get baudrate() {
                return self.baudrate;
            },
            async setBaudrate(b) {
                self.baudrate = b;
            },
            flushInput() {
                self.rxChunks = [];
                lineBuf = "";
            },
            cancelIo() {
                while (self.rxWaiters.length) self.rxWaiters.shift()(Buffer.alloc(0));
            },
            async write(data) {
                if (!self.binaryMode) {
                    self.atBuf += data.toString("ascii");
                    let nl;
                    while ((nl = self.atBuf.indexOf("\n")) >= 0) {
                        const cmd = self.atBuf.slice(0, nl).trim();
                        self.atBuf = self.atBuf.slice(nl + 1);
                        if (cmd === "AT+E5STAT?") {
                            if (self.dropFirstAtQueries > 0) {
                                self.dropFirstAtQueries--;
                            } else {
                                const modeStr =
                                    self.boardMode === BIN_MODE_SLE
                                        ? "SLE"
                                        : self.boardMode === BIN_MODE_WIRED
                                          ? "WIRED"
                                          : "IDLE";
                                self.enqueueRx(
                                    Buffer.from(
                                        `+E5STAT:${modeStr},E2BB006329A6,0.4.0,dev,READY,E2826BF1714E,ANY,-30,OFF,0.0.0.0,0,0,NONE,FFFF,NONE\r\nOK\r\n`
                                    )
                                );
                            }
                        } else if (cmd.startsWith("AT+E5BIN=")) {
                            const baud = Number(cmd.slice("AT+E5BIN=".length));
                            self.binaryMode = true;
                            self.enqueueRx(Buffer.from(`+E5BIN:OK,${baud},512\r\nOK\r\n`));
                        }
                    }
                    return;
                }
                self.parser.push(data);
                let frame;
                while ((frame = self.parser.popFrame())) {
                    self.commandsSeen.push(frame.msgType);
                    if (frame.msgType === BIN_CMD_PING) {
                        self.pingCount++;
                        self.enqueueRx(
                            encodeBinFrame(BIN_CMD_PING, frame.seq, self.buildStatusPayload(), BIN_STATUS_OK)
                        );
                    } else if (frame.msgType === BIN_CMD_SET_MODE) {
                        self.modeChanges.push([...frame.payload]);
                        if (frame.payload[0] <= 3) self.boardMode = frame.payload[0];
                        self.enqueueRx(
                            encodeBinFrame(BIN_CMD_SET_MODE, frame.seq, self.buildStatusPayload(), BIN_STATUS_OK)
                        );
                    } else if (frame.msgType === BIN_CMD_SET_INTV) {
                        self.connInterval = frame.payload.readUInt16LE(0);
                        self.enqueueRx(
                            encodeBinFrame(BIN_CMD_SET_INTV, frame.seq, self.buildStatusPayload(), BIN_STATUS_OK)
                        );
                    } else if (frame.msgType === BIN_CMD_NEW_SESSION) {
                        self.newSessionNonces.push(Buffer.from(frame.payload));
                        const sessFlags = frame.payload.length >= 9 ? frame.payload[8] : 0;
                        const sessProfile = frame.payload.length >= 10 ? frame.payload[9] : 0;
                        if (self.rejectWiredSessionFlag && frame.payload.length >= 9) {
                            self.enqueueRx(
                                encodeBinFrame(BIN_CMD_NEW_SESSION, frame.seq, Buffer.alloc(0), BIN_STATUS_PARAM_ERR)
                            );
                        } else {
                            self.sessionProfile = sessProfile;
                            if (
                                self.activateHostDma &&
                                self.boardMode === BIN_MODE_SLE &&
                                (sessFlags & BIN_SESSION_FLAG_SLE_RX_DMA) !== 0
                            ) {
                                self.features |= FW_FEAT_SLE_RX_DMA_ACTIVE;
                                if (sessProfile === BIN_SESSION_PROFILE_FLASH) self.connInterval = 0x0c;
                            }
                            self.enqueueRx(
                                encodeBinFrame(
                                    BIN_CMD_NEW_SESSION,
                                    frame.seq,
                                    frame.payload.subarray(0, 8),
                                    BIN_STATUS_OK
                                )
                            );
                        }
                    } else if (frame.msgType === BIN_CMD_SCAN) {
                        const active = frame.payload.length > 0 && frame.payload[0] !== 0 ? 1 : 0;
                        const out = Buffer.alloc(2 + self.scanTargets.length * BIN_SCAN_ENTRY_SIZE);
                        out[0] = self.scanTargets.length;
                        out[1] = active;
                        for (let i = 0; i < self.scanTargets.length; i++) {
                            const t = self.scanTargets[i];
                            const off = 2 + i * BIN_SCAN_ENTRY_SIZE;
                            Buffer.from(t.mac, "hex").copy(out, off);
                            out.writeInt8(t.rssi, off + 6);
                            out[off + 7] = t.pinnedTo ? 1 : 0;
                            if (t.pinnedTo) Buffer.from(t.pinnedTo, "hex").copy(out, off + 8);
                            out.writeUInt32LE(t.ageMs || 10, off + 14);
                        }
                        self.enqueueRx(encodeBinFrame(BIN_CMD_SCAN, frame.seq, out, BIN_STATUS_OK));
                    } else if (frame.msgType === BIN_CMD_IDENTIFY) {
                        const dur = frame.payload.length >= 2 ? frame.payload.readUInt16LE(0) : 3000;
                        self.identifyCalls.push(dur);
                        self.enqueueRx(encodeBinFrame(BIN_CMD_IDENTIFY, frame.seq, Buffer.alloc(0), BIN_STATUS_OK));
                    } else if (frame.msgType === BIN_CMD_REBOOT) {
                        self.rebootCalls++;
                        self.binaryMode = false;
                        self.enqueueRx(encodeBinFrame(BIN_CMD_REBOOT, frame.seq, Buffer.alloc(0), BIN_STATUS_OK));
                    } else if (frame.msgType === BIN_CMD_TRANSFER_ABORT) {
                        self.abortsSeen.push({ seq: frame.seq, route: frame.payload[0] });
                    } else if (frame.msgType === BIN_CMD_EXIT_BIN) {
                        self.exitBinSeen = true;
                        if (self.exitStatus === BIN_STATUS_OK) {
                            self.binaryMode = false;
                            self.sessionProfile = 0;
                        }
                        self.enqueueRx(encodeBinFrame(BIN_CMD_EXIT_BIN, frame.seq, Buffer.alloc(0), self.exitStatus));
                    } else if (frame.msgType === BIN_CMD_DAP_SLE || frame.msgType === BIN_CMD_DAP_WIRED) {
                        self.dapSeqsSeen.push(frame.seq);
                        if (self.crcErrNextDap > 0) {
                            self.crcErrNextDap--;
                            self.enqueueRx(
                                encodeBinFrame(frame.msgType, frame.seq, Buffer.alloc(0), BIN_STATUS_CRC_ERR)
                            );
                        } else {
                            const rsp = self._handleDap(frame.payload);
                            self.enqueueRx(encodeBinFrame(frame.msgType, frame.seq, rsp, BIN_STATUS_OK));
                        }
                    } else if (
                        frame.msgType === BIN_CMD_STREAM_CTRL_SLE ||
                        frame.msgType === BIN_CMD_STREAM_CTRL_WIRED
                    ) {
                        const rsp = self._handleStreamCtrl(frame.payload);
                        if (rsp) self.enqueueRx(encodeBinFrame(frame.msgType, frame.seq, rsp, BIN_STATUS_OK));
                    } else if (frame.msgType === BIN_CMD_STREAM_HOST_CTRL) {
                        const rsp = Buffer.alloc(BIN_HOST_STATS_PAYLOAD_SIZE);
                        rsp.writeUInt32LE(self.streamSeq, 4);
                        self.enqueueRx(encodeBinFrame(BIN_CMD_STREAM_HOST_CTRL, frame.seq, rsp, BIN_STATUS_OK));
                    }
                }
            },
            async readSome() {
                if (self.closed) return Buffer.alloc(0);
                if (self.rxChunks.length) return self.rxChunks.shift();
                return new Promise((resolve) => {
                    let done = false;
                    const cancelTimer = () => (clock ? clock.cancel(timer) : clearTimeout(timer));
                    const waiter = (buf) => {
                        if (done) return;
                        done = true;
                        cancelTimer();
                        resolve(buf);
                    };
                    const onTimeout = () => {
                        if (done) return;
                        done = true;
                        const idx = self.rxWaiters.indexOf(waiter);
                        if (idx >= 0) self.rxWaiters.splice(idx, 1);
                        resolve(Buffer.alloc(0));
                    };
                    const timer = clock ? clock.schedule(onTimeout, 5) : setTimeout(onTimeout, 5);
                    self.rxWaiters.push(waiter);
                });
            },
            async readLine() {
                while (!self.closed) {
                    const nl = lineBuf.indexOf("\n");
                    if (nl >= 0) {
                        const line = lineBuf.slice(0, nl).trim();
                        lineBuf = lineBuf.slice(nl + 1);
                        return line;
                    }
                    const chunk = await this.readSome();
                    if (!chunk.length) return null;
                    lineBuf += chunk.toString("ascii");
                }
                return null;
            },
            async close() {
                self.closed = true;
                this.cancelIo();
            }
        };
    }
}

(async () => {
    await scenario(
        "Win32SerialPort keeps DTR/RTS inactive, handles overlapped IO_PENDING, and closes cleanly",
        async () => {
            assert.strictEqual(normalizeSerialPortName("serial:COM17"), "COM17");
            assert.strictEqual(normalizeSerialPortName("  "), "");
            let capturedDcb = null;
            let readCalls = 0;
            let closedHandles = 0;
            const fakeApi = {
                CreateFileW: () => 101,
                CreateEventW: () => 201,
                ResetEvent: () => 1,
                SetupComm: () => 1,
                GetCommState: (_h, dcb) => {
                    dcb.writeUInt32LE(28, 0);
                    return 1;
                },
                SetCommState: (_h, dcb) => {
                    capturedDcb = Buffer.from(dcb);
                    return 1;
                },
                SetCommTimeouts: (_h, t) => {
                    assert.deepStrictEqual(
                        [0, 4, 8, 12, 16].map((i) => t.readUInt32LE(i)),
                        [0xffffffff, 0, 0, 0, 1000]
                    );
                    return 1;
                },
                SetCommMask: (_h, mask) => Number(mask === 1),
                PurgeComm: () => 1,
                CancelIoEx: () => 1,
                CloseHandle: () => {
                    closedHandles++;
                    return 1;
                },
                GetLastError: () => 997, // ERROR_IO_PENDING
                ReadFile: (_h, buf, _n, countBuf) => {
                    readCalls++;
                    if (readCalls === 1) {
                        Buffer.from("OK\r\n").copy(buf, 0);
                        countBuf.writeUInt32LE(4, 0);
                        return 0; // pending -> resolved via GetOverlappedResult
                    }
                    countBuf.writeUInt32LE(0, 0);
                    return 1;
                },
                WriteFile: (_h, data, len, countBuf) => {
                    countBuf.writeUInt32LE(len, 0);
                    return 1;
                },
                GetOverlappedResult: {
                    async: (_h, _ov, countBuf, _wait, cb) => {
                        setImmediate(() => cb(null, 1));
                    }
                },
                winmm: { timeBeginPeriod: () => 0, timeEndPeriod: () => 0 }
            };
            const port = new Win32SerialPort("COM17", 2000000, { api: fakeApi });
            assert.ok(capturedDcb);
            assert.strictEqual(capturedDcb.readUInt32LE(4), 2000000);
            // fBinary=1, fDtrControl=0, fRtsControl=0 (never resets WS63)
            assert.strictEqual(capturedDcb.readUInt32LE(8), 0x00000001);
            await port.write(Buffer.from("AT\r\n"));
            assert.strictEqual(await port.readLine(200), "OK");
            await port.setBaudrate(115200);
            assert.strictEqual(port.baudrate, 115200);
            await port.close();
            assert.strictEqual(closedHandles, 4);
        }
    );

    await scenario("Win32 RX drains bursts and keeps one cancellable wait across idle ticks", async () => {
        const clock = new FakeClock();
        let pending = null;
        let stale = true;
        let reads = 0;
        let waits = 0;
        let cancelled = 0;
        let closed = 0;
        let failure = 0;
        let buffered = 0;
        let wake = null;
        const reap = (_h, ov) => {
            assert.strictEqual(ov, pending.ov);
            pending = null;
            return failure ? 0 : 1;
        };
        reap.async = (h, ov, _count, wait, cb) => {
            assert.strictEqual(wait, 1);
            assert.ok(cancelled);
            cb(null, reap(h, ov));
        };
        const api = {
            CreateFileW: () => 101,
            CreateEventW: () => 201,
            ResetEvent: () => {
                assert.strictEqual(pending, null, "never reuse an active OVERLAPPED");
                return 1;
            },
            SetupComm: () => 1,
            GetCommState: () => 1,
            SetCommState: () => Number(!pending),
            SetCommTimeouts: () => 1,
            SetCommMask: (_h, mask) => Number(mask === 1),
            PurgeComm: () => 1,
            GetLastError: () => failure || 997,
            ReadFile: (_h, buf, n, count) => {
                reads++;
                const size = Math.min(buffered, n);
                buf.fill(reads & 255, 0, size);
                buffered -= size;
                count.writeUInt32LE(size);
                return 1;
            },
            WaitCommEvent: (_h, mask, ov) => {
                waits++;
                if (stale) {
                    stale = false;
                    mask.writeUInt32LE(1);
                    return 1;
                }
                if (!failure) pending = { mask, ov };
                return 0;
            },
            WaitForSingleObject: {
                async: (_event, ms, cb) => {
                    assert.strictEqual(ms, 20);
                    if (buffered) {
                        pending.mask.writeUInt32LE(1);
                        cb(null, 0);
                    } else if (wake === false) {
                        wake = cb;
                    } else {
                        clock.time += ms;
                        cb(null, 258);
                    }
                }
            },
            GetOverlappedResult: reap,
            CancelIoEx: () => {
                cancelled++;
                if (typeof wake === "function") {
                    failure = 995;
                    wake(null, 0);
                    wake = null;
                }
                return 1;
            },
            CloseHandle: () => {
                assert.strictEqual(pending, null);
                closed++;
                return 1;
            }
        };
        const port = new Win32SerialPort("COM99", 2000000, { api, clock });
        assert.strictEqual(await port.readLine(60), null);
        assert.deepStrictEqual([reads, waits, cancelled], [2, 2, 0]);
        buffered = 32768 * 32 + 7;
        const first = await port.readSome(32768);
        for (let i = 1; i < 32; i++) assert.strictEqual((await port.readSome(32768)).length, 32768);
        assert.strictEqual(first[0], 3);
        assert.strictEqual((await port.readSome(32768)).length, 7);
        assert.deepStrictEqual([reads, waits], [35, 2]);
        assert.strictEqual((await port.readSome()).length, 0);
        await port.setBaudrate(115200);
        assert.strictEqual(cancelled, 1);
        failure = 5;
        await assert.rejects(port.readSome(), /WaitCommEvent.*5/);
        failure = 0;
        wake = false;
        const reading = port.readSome();
        await assert.rejects(port.readSome(), /Concurrent/);
        await port.close();
        assert.strictEqual((await reading).length, 0);
        assert.strictEqual(closed, 4);
        failure = 0;
        const idle = new Win32SerialPort("COM99", 2000000, { api, clock });
        await idle.readSome();
        await idle.close();
        assert.strictEqual(closed, 8);
    });

    await scenario(
        "LinuxSerialPort configures termios2 BOTHER arbitrary baud and reads/writes asynchronously",
        async () => {
            let termiosBuf = null;
            let readOnce = false;
            const fakeLinuxApi = {
                koffi: { errno: () => 0 },
                open: () => 7,
                close: () => 0,
                ioctlPtr: (_fd, req, buf) => {
                    if (req === 0x402c542b) termiosBuf = Buffer.from(buf);
                    return 0;
                },
                ioctlInt: () => 0,
                poll: {
                    async: (_pfd, _n, _ms, cb) => setImmediate(() => cb(null, readOnce ? 0 : 1))
                },
                read: (_fd, buf) => {
                    readOnce = true;
                    Buffer.from("HI\n").copy(buf, 0);
                    return 3;
                },
                write: {
                    async: (_fd, _buf, len, cb) => setImmediate(() => cb(null, len))
                }
            };
            const port = new LinuxSerialPort("/dev/ttyUSB0", 2000000, { api: fakeLinuxApi });
            assert.ok(termiosBuf);
            assert.strictEqual(termiosBuf.readUInt32LE(36), 2000000);
            assert.strictEqual(termiosBuf.readUInt32LE(40), 2000000);
            await port.write(Buffer.from("AT\r\n"));
            assert.strictEqual(await port.readLine(200), "HI");
            await port.close();
        }
    );

    await scenario(
        "Protocol v4 SLE transport requires SLE mode without mutating board mode and keeps SLE persistent across EXIT_BIN",
        async () => {
            // 1. Non-SLE board (IDLE) rejects wireless open without sending SET_MODE
            const idleDevice = new FakeNearDapDevice({ startInBinary: true, boardMode: BIN_MODE_IDLE });
            const idleTransport = new NearDapTransport({
                port: "COM17",
                wireless: true,
                portFactory: () => idleDevice.createPort()
            });
            await assert.rejects(idleTransport.open(), {
                code: "NEARDAP_SLE_LINK",
                i18nKey: "neardap.sleModeRequired"
            });
            assert.deepStrictEqual(idleDevice.modeChanges, []);
            assert.strictEqual(idleDevice.boardMode, BIN_MODE_IDLE);
            assert.strictEqual(idleDevice.closed, true);

            // 2. SLE board opens cleanly, stays in SLE mode across EXIT_BIN/park, and sends zero SET_MODE
            for (const fail of [false, true]) {
                const device = new FakeNearDapDevice({ startInBinary: true, boardMode: BIN_MODE_SLE });
                const transport = new NearDapTransport({
                    port: "COM17",
                    wireless: true,
                    peer: fail ? "E2BB006329A6" : "",
                    portFactory: () => device.createPort()
                });
                if (fail) {
                    await assert.rejects(transport.open(), { code: "NEARDAP_PEER_INVALID" });
                } else {
                    await transport.open();
                    assert.strictEqual(device.boardMode, BIN_MODE_SLE);
                    let modeAtPark;
                    await transport.close({
                        park: () => {
                            modeAtPark = device.boardMode;
                            return false;
                        }
                    });
                    assert.strictEqual(modeAtPark, BIN_MODE_SLE);
                }
                assert.strictEqual(device.newSessionNonces[0].length, 10);
                assert.deepStrictEqual(device.modeChanges, []);
                assert.strictEqual(device.boardMode, BIN_MODE_SLE);
                assert.strictEqual(device.closed, true);
            }
        }
    );

    await scenario("A rejected EXIT_BIN closes the port instead of parking the binary stream", async () => {
        const device = new FakeNearDapDevice({ startInBinary: true, exitStatus: BIN_STATUS_PARAM_ERR });
        const transport = new NearDapTransport({
            port: "COM17",
            wireless: true,
            portFactory: () => device.createPort()
        });
        let parked = false;
        await transport.open();
        await transport.close({ park: () => (parked = true) });
        assert.deepStrictEqual(device.modeChanges, []);
        assert.strictEqual(transport.lastExitAck, false);
        assert.strictEqual(parked, false);
        assert.strictEqual(device.closed, true);
    });

    await scenario("Parked SLE UART exits binary mode and renegotiates with a new session nonce", async () => {
        const device = new FakeNearDapDevice({ startInBinary: true });
        const clock = new FakeClock();
        let opens = 0;
        const options = {
            port: "COM17",
            wireless: true,
            clock,
            portFactory: () => {
                opens++;
                return device.createPort();
            }
        };
        const initial = new NearDapTransport(options);
        const next = new NearDapTransport(options);
        let idle;
        try {
            await initial.open();
            await initial.close({ park: (serial) => (idle = serial) });
            assert.ok(initial.lastExitAck && idle);
            assert.strictEqual(device.binaryMode, false);
            assert.strictEqual(device.closed, false);
            const reattach = next.open(idle);
            await clock.advance(100);
            const status = await reattach;
            assert.strictEqual(status.boardMode, "SLE");
            assert.strictEqual(opens, 1);
            assert.strictEqual(device.newSessionNonces.length, 2);
            assert.notDeepStrictEqual(...device.newSessionNonces);
            await next.close({ park: () => false });
            assert.strictEqual(device.closed, true);
        } finally {
            await initial.close();
            await next.close();
        }
    });

    await scenario(
        "NearDapTransport upgrades AT to 2M binary mode, negotiates SLE interval, and exits cleanly",
        async () => {
            const device = new FakeNearDapDevice({
                startInBinary: false,
                boardMode: BIN_MODE_SLE,
                connInterval: 0x14
            });
            const clock = new FakeClock(1000);
            const autoTick = setInterval(() => clock.advance(50), 2);
            try {
                const transport = new NearDapTransport({
                    port: "COM17",
                    wireless: true,
                    highBaudrate: 2000000,
                    sleInterval: 0x0c,
                    clock,
                    portFactory: () => device.createPort()
                });
                const status = await transport.open();
                assert.strictEqual(transport.binaryMode, true);
                assert.strictEqual(status.streamSupported, true);
                assert.strictEqual(status.connInterval, 0x0c);
                assert.strictEqual(transport.serialNumber, "NEARDAP-E2BB006329A6");

                const hostStats = await transport.streamHostCtrl();
                assert.strictEqual(hostStats.sleRxFrames, 0);

                const swd = new CmsisDapSwd(transport);
                const conn = await swd.connect(8000000, 0);
                assert.strictEqual(conn.dpidr, 0x6ba02477);
                const word = await swd.readMemory(0x20000000, 4, 0);
                assert.strictEqual(word.readUInt32LE(0), 100);
                await swd.writeMemory(0x20000000, Buffer.from([42, 0, 0, 0]), 0);
                assert.strictEqual((await swd.readMemory(0x20000000, 4, 0)).readUInt32LE(0), 42);

                await transport.close();
                assert.strictEqual(device.exitBinSeen, true);
                assert.deepStrictEqual(device.modeChanges, []);
                assert.strictEqual(device.boardMode, BIN_MODE_SLE);
            } finally {
                clearInterval(autoTick);
            }
        }
    );

    await scenario(
        "NearDapSamplingSession streams batches, pauses for SWD read/write/peripherals/chipInfo, and drains final batch on stop",
        async () => {
            const device = new FakeNearDapDevice({ startInBinary: true });
            const clock = new FakeClock(10000);
            const autoTick = setInterval(() => clock.advance(20), 2);
            const deliveredFrames = [];
            const gaps = [];
            let confirmed = 0;

            try {
                const session = new NearDapSamplingSession(
                    {
                        port: "COM17",
                        wireless: true,
                        clockHz: 8000000,
                        target: "stm32h7x.cfg",
                        clock,
                        portFactory: () => device.createPort()
                    },
                    {
                        onConnectionConfirmed: () => confirmed++,
                        onSampleFrames: (frames) => deliveredFrames.push(...frames),
                        onSampleGap: (gap) => gaps.push(gap)
                    }
                );

                session.setSamplingPlan({
                    graphItems: [
                        { name: "v0", address: 0x20000000, size: 4 },
                        { name: "v1", address: 0x20000004, size: 4 }
                    ],
                    sidebarItems: [{ name: "v0", address: 0x20000000, size: 4 }],
                    ramSectionRanges: [{ start: 0x20000000, end: 0x20020000 }],
                    graphIntervalMs: 1, // 1000 Hz
                    unlimited: false
                });
                session.setSamplingEnabled(true);

                assert.strictEqual(await session.start(), true);
                assert.strictEqual(confirmed, 1);
                assert.ok(device.streamConfig);
                assert.strictEqual(device.streamConfig.rateHz, 1000);

                // Simulate Target WS63 pushing a batch of 5 samples
                device.pushStreamBatch(5, 0, 1000000n);
                await new Promise((r) => setTimeout(r, 25));
                assert.strictEqual(deliveredFrames.length, 5);
                assert.strictEqual(deliveredFrames[0].samples[0].bytes.readUInt32LE(0), 100);
                assert.strictEqual(deliveredFrames[0].samples[1].bytes.readUInt32LE(0), 200);

                // Verify writeAndVerify pauses stream, writes via SWD, verifies readback, and resumes stream
                const writeRes = await session.writeAndVerify([
                    { name: "v0", address: 0x20000000, bytes: Buffer.from([77, 0, 0, 0]) }
                ]);
                assert.strictEqual(writeRes.before[0].bytes.readUInt32LE(0), 100);
                assert.strictEqual(writeRes.after[0].bytes.readUInt32LE(0), 77);
                assert.ok(device.streamConfig, "stream resumed automatically after write");

                // Verify readOnce & peripheralTransaction work during active session
                const readRes = await session.readOnce([{ name: "v0", address: 0x20000000, size: 4 }]);
                assert.strictEqual(readRes[0].bytes.readUInt32LE(0), 77);

                const periph = await session.peripheralTransaction({
                    endian: "little",
                    reads: [{ address: 0x40020000, size: 4 }],
                    writes: [
                        {
                            address: 0x40020000,
                            size: 4,
                            expected: [0x78, 0x56, 0x34, 0x12],
                            bytes: [0x01, 0x02, 0x03, 0x04]
                        }
                    ]
                });
                assert.deepStrictEqual(periph.reads[0], [0x78, 0x56, 0x34, 0x12]);
                assert.deepStrictEqual(periph.writes[0].readBack, [0x01, 0x02, 0x03, 0x04]);

                // Verify chip info, fault info, and Cortex-M target control
                const chip = await session.readChipInfo();
                assert.strictEqual(chip.probeName, "Near-DAP (SLE)");
                assert.strictEqual(chip.core, "Cortex-M7");
                const fault = await session.readFaultInfo();
                assert.strictEqual(fault.targetState, "running");
                const halted = await session.controlTarget("pause");
                assert.strictEqual(halted.state, "halted");
                const resumed = await session.controlTarget("continue");
                assert.strictEqual(resumed.state, "running");

                // Verify stats include generic telemetryMetrics
                const stats = session.stats();
                assert.strictEqual(stats.backend, "near-dap");
                assert.strictEqual(stats.adapterSpeedKhz, 8000);
                assert.ok(stats.telemetryMetrics.some((m) => m.id === "link" && m.value.includes("SLE 4M")));

                const beforeStop = deliveredFrames.length;
                assert.strictEqual(await session.stop(), true);
                assert.ok(deliveredFrames.length > beforeStop, "final batch drained on stop");
                assert.strictEqual(device.exitBinSeen, true);
            } finally {
                clearInterval(autoTick);
            }
        }
    );

    await scenario("NearDapSamplingSession rejects firmware without streamSupported flag", async () => {
        const device = new FakeNearDapDevice({ startInBinary: true, streamSupported: false });
        const clock = new FakeClock(1000);
        const autoTick = setInterval(() => clock.advance(20), 2);
        try {
            const session = new NearDapSamplingSession({
                port: "COM17",
                wireless: true,
                clock,
                portFactory: () => device.createPort()
            });
            session.setSamplingEnabled(true);
            await assert.rejects(session.start(), { code: "NEARDAP_UNSUPPORTED_FIRMWARE" });
        } finally {
            clearInterval(autoTick);
        }
    });

    await scenario(
        "NearDapSamplingSession sliding 1s rate window stays smooth across 1s boundaries and decays when idle",
        async () => {
            const clock = new FakeClock();
            const session = new NearDapSamplingSession({ port: "COM17", wireless: true, clock });
            session.samplingEnabled = true;
            session.setSamplingPlan({
                graphItems: [{ name: "uwTick", address: 0x20000000, size: 4 }],
                sidebarItems: [{ name: "uwTick", address: 0x20000000, size: 4 }],
                graphIntervalMs: 0.05 // 20 kHz
            });
            session._resetThroughput();

            // Feed steady 196-sample batches at a non-divisor interval (9.382 ms ~= 20,891 Hz) for 2.2 seconds.
            // With an exact monotonic anchor span, rate stays tightly centered on 20,891 Hz instead of bouncing
            // between two quantized integer multiples of 196 Hz (20,776 vs 20,972).
            const ratesAfterWarmup = [];
            for (let step = 1; step <= 230; step++) {
                await clock.advance(9.382);
                session._updateThroughput(1200, 196, 196, 1);
                if (step >= 20) ratesAfterWarmup.push(session.stats().actualHz);
            }
            const minHz = Math.min(...ratesAfterWarmup);
            const maxHz = Math.max(...ratesAfterWarmup);
            assert.ok(
                minHz >= 20850 && maxHz <= 20930,
                `Expected continuous ~20,891 Hz sliding window without 196 Hz quantization, got [${minHz}, ${maxHz}]`
            );
            assert.ok(session.stats().bytesPerSecond >= 127000 && session.stats().bytesPerSecond <= 129000);

            // If stream stalls > 1 s, reported rate decays to 0 cleanly
            await clock.advance(1200);
            assert.strictEqual(session.stats().actualHz, 0);
            assert.strictEqual(session.stats().bytesPerSecond, 0);
        }
    );

    await scenario(
        "NearDapSamplingSession seamlessly reconfigures when adding a second variable (including unaligned/non-RAM)",
        async () => {
            const device = new FakeNearDapDevice({ startInBinary: true, wireless: true });
            device.writeWord(0x20000000, 0x11223344);
            device.writeWord(0x20000021, 0x55667788); // unaligned 32-bit value
            device.writeWord(0x08001000, 0xdeadbeef); // read-only Flash const outside writable RAM sections
            const clock = new FakeClock();
            const autoTick = setInterval(() => clock.advance(10), 2);
            try {
                const seen = new Map();
                const errors = [];
                const session = new NearDapSamplingSession(
                    {
                        port: "COM17",
                        wireless: true,
                        clock,
                        portFactory: () => device.createPort()
                    },
                    {
                        onSampleFrames: (frames) => {
                            for (const f of frames) {
                                for (const s of f.samples) seen.set(s.name, s.bytes);
                            }
                        },
                        onError: (err) => errors.push(err)
                    }
                );
                session.setSamplingPlan({
                    graphItems: [{ name: "uwTick", address: 0x20000000, size: 4 }],
                    sidebarItems: [{ name: "uwTick", address: 0x20000000, size: 4 }],
                    ramSectionRanges: [{ start: 0x20000000, end: 0x20001000 }],
                    graphIntervalMs: 1,
                    unlimited: true
                });
                await session.start();
                session.setSamplingEnabled(true);
                await session.waitForIdle();
                assert.strictEqual(device.streamConfig.rateHz, 25000);
                device.pushStreamBatch(4, 0, 1000n);
                await new Promise((r) => setTimeout(r, 25));
                assert.strictEqual(seen.get("uwTick")?.readUInt32LE(0), 0x11223344);

                // Add an unaligned scalar + a Flash const outside writable RAM and verify seamless reconfigure
                seen.clear();
                session.setSamplingPlan({
                    graphItems: [
                        { name: "uwTick", address: 0x20000000, size: 4 },
                        { name: "packedVar", address: 0x20000021, size: 4 },
                        { name: "roConst", address: 0x08001000, size: 4 }
                    ],
                    sidebarItems: [
                        { name: "uwTick", address: 0x20000000, size: 4 },
                        { name: "packedVar", address: 0x20000021, size: 4 },
                        { name: "roConst", address: 0x08001000, size: 4 }
                    ],
                    ramSectionRanges: [{ start: 0x20000000, end: 0x20001000 }],
                    graphIntervalMs: 1,
                    unlimited: true
                });
                await session.waitForIdle();
                assert.strictEqual(errors.length, 0, `Unexpected errors: ${errors.map((e) => e.message)}`);
                assert.strictEqual(
                    device.streamConfig.vars.length,
                    5,
                    "1 aligned u32 + 3 aligned chunks for unaligned u32 + 1 Flash const u32"
                );
                assert.ok(
                    (device.streamConfig.flags & STREAM_FLAG_AUTO_MAX_RATE) !== 0,
                    "unlimited mode delegates rate calculation to firmware via STREAM_FLAG_AUTO_MAX_RATE"
                );
                assert.strictEqual(device.streamConfig.rateHz, 25000);
                device.pushStreamBatch(4, 0, 2000n);
                await new Promise((r) => setTimeout(r, 25));
                assert.strictEqual(seen.get("uwTick")?.readUInt32LE(0), 0x11223344);
                assert.strictEqual(seen.get("packedVar")?.readUInt32LE(0), 0x55667788);
                assert.strictEqual(seen.get("roConst")?.readUInt32LE(0), 0xdeadbeef);

                assert.strictEqual(await session.stop({ discardPending: true }), true);
            } finally {
                clearInterval(autoTick);
            }
        }
    );

    await scenario(
        "NearDapSamplingSession delegates SWD fault isolation to firmware STREAM_FLAG_ISOLATE_FAULT without stopping healthy vars",
        async () => {
            const device = new FakeNearDapDevice({
                startInBinary: true,
                wireless: true,
                lastErrVarIdx: 1,
                lastErrAck: 4,
                faultedVarMask: 1n << 1n
            });
            device.writeWord(0x20000000, 0xabcdef01);
            const clock = new FakeClock();
            const autoTick = setInterval(() => clock.advance(10), 2);
            try {
                const errors = [];
                const lastSamples = new Map();
                const session = new NearDapSamplingSession(
                    {
                        port: "COM17",
                        wireless: true,
                        clockHz: 8000000,
                        clock,
                        portFactory: () => device.createPort()
                    },
                    {
                        onSampleFrames: (frames) => {
                            for (const f of frames) {
                                for (const s of f.samples) {
                                    lastSamples.set(s.name, s);
                                }
                            }
                        },
                        onError: (err) => errors.push(err)
                    }
                );
                session.setSamplingPlan({
                    graphItems: [
                        { name: "uwTick", address: 0x20000000, size: 4 },
                        { name: "badD2Var", address: 0x30000000, size: 4 }
                    ],
                    sidebarItems: [
                        { name: "uwTick", address: 0x20000000, size: 4 },
                        { name: "badD2Var", address: 0x30000000, size: 4 }
                    ],
                    graphIntervalMs: 1,
                    unlimited: true
                });
                await session.start();
                session.setSamplingEnabled(true);
                await session.waitForIdle();
                assert.strictEqual(device.streamConfig.vars.length, 2);
                assert.ok((device.streamConfig.flags & STREAM_FLAG_ISOLATE_FAULT) !== 0);

                // Firmware isolates slot 1 locally and flags FAULT_ISOLATED in batches without dropping the stream.
                device.streamSeq++; // the initial isolation event was lost
                device.pushStreamBatch(2, 0, 1000n, { hasMask: true });
                await waitFor(() => errors.length >= 1, 1000, "firmware fault isolation report");
                await session.waitForIdle();

                assert.strictEqual(device.streamStopCount, 0, "stream must keep running without host stop/restart");
                assert.strictEqual(errors.length, 1);
                assert.ok(errors[0].message.includes("badD2Var") && errors[0].message.includes("30000000"));
                assert.strictEqual(session.stats().nearDapStreamStats.faultedVarMask, "2");
                assert.strictEqual(lastSamples.get("badD2Var")?.failed, true);
                assert.strictEqual(lastSamples.get("badD2Var")?.bytes, null);
                assert.strictEqual(lastSamples.get("uwTick")?.failed, false);

                // Subsequent batches decode healthy uwTick while marking isolated badD2Var failed=true.
                lastSamples.clear();
                device.pushStreamBatch(2, 2, 5000n, { hasMask: true });
                await waitFor(() => lastSamples.get("badD2Var")?.failed === true, 1000, "isolated sample marker");
                assert.strictEqual(lastSamples.get("uwTick")?.bytes?.readUInt32LE(0), 0xabcdef01);
                assert.strictEqual(lastSamples.get("uwTick")?.failed, false);
                assert.strictEqual(lastSamples.get("badD2Var")?.failed, true);
                assert.strictEqual(lastSamples.get("badD2Var")?.bytes, null);
                assert.strictEqual(await session.stop({ discardPending: true }), true);
            } finally {
                clearInterval(autoTick);
            }
        }
    );

    await scenario(
        "NearDapTransport sends v3 10B NEW_SESSION, reuses the same seq on dapExchange retry, and supports transferAbort",
        async () => {
            const device = new FakeNearDapDevice({ startInBinary: true, crcErrNextDap: 2 });
            const clock = new FakeClock(1000);
            const autoTick = setInterval(() => clock.advance(20), 2);
            try {
                const transport = new NearDapTransport({
                    port: "COM17",
                    wireless: true,
                    sleInterval: 0x0c,
                    clock,
                    portFactory: () => device.createPort()
                });
                await transport.open();
                assert.strictEqual(device.newSessionNonces.length, 1);
                assert.strictEqual(device.newSessionNonces[0].length, 10);

                // First two attempts return BIN_STATUS_CRC_ERR; retries must reuse the exact same seq for Go-Back-N.
                const rsp = await transport.dapExchange(Buffer.from([0x02, 0x01]));
                assert.deepStrictEqual(rsp, Buffer.from([0x02, 0x01]));
                assert.strictEqual(device.dapSeqsSeen.length, 3);
                assert.strictEqual(new Set(device.dapSeqsSeen).size, 1, "all retries must reuse the same seq");

                await transport.transferAbort();
                assert.deepStrictEqual(device.abortsSeen, [{ seq: 0, route: BIN_CMD_DAP_SLE }]);
                await transport.close();
            } finally {
                clearInterval(autoTick);
            }
        }
    );

    await scenario(
        "NearDapSamplingSession honors firmware-advertised maxStreamVars (48 / 32 / 16) with overflow host polling",
        async () => {
            const makeVars = (count) =>
                Array.from({ length: count }, (_, i) => ({
                    name: `v${i}`,
                    address: 0x20000000 + i * 4,
                    size: 4
                }));

            // 1. 48-variable capable firmware streams all 48 items in hardware with zero overflow.
            const dev48 = new FakeNearDapDevice({ startInBinary: true, maxStreamVars: 48 });
            for (let i = 0; i < 48; i++) dev48.writeWord(0x20000000 + i * 4, 1000 + i);
            const clock48 = new FakeClock(5000);
            const tick48 = setInterval(() => clock48.advance(20), 2);
            try {
                const seen = new Map();
                const session = new NearDapSamplingSession(
                    { port: "COM17", wireless: true, clock: clock48, portFactory: () => dev48.createPort() },
                    {
                        onSampleFrames: (frames) => {
                            for (const f of frames) {
                                for (const s of f.samples) seen.set(s.name, s.bytes?.readUInt32LE(0));
                            }
                        }
                    }
                );
                const vars48 = makeVars(48);
                session.setSamplingPlan({ graphItems: vars48, sidebarItems: vars48, graphIntervalMs: 2 });
                session.setSamplingEnabled(true);
                await session.start();
                assert.strictEqual(dev48.streamConfig.vars.length, 48);
                assert.deepStrictEqual(dev48.streamStartCountsSeen, [48]);
                const st48 = session.stats();
                assert.strictEqual(st48.nearDapMaxItems, 48);
                assert.strictEqual(st48.nearDapOverflowCount, 0);
                assert.ok(st48.telemetryMetrics.some((m) => m.id === "slots" && m.value === "48/48"));

                dev48.pushStreamBatch(2, 0, 1000000n);
                await new Promise((r) => setTimeout(r, 25));
                assert.strictEqual(seen.get("v0"), 1000);
                assert.strictEqual(seen.get("v47"), 1047);
                await session.stop({ discardPending: true });
            } finally {
                clearInterval(tick48);
            }

            // 2. Firmware advertising maxStreamVars=32 directly compiles 32 hardware slots + 8 host-polled items on first try.
            const dev32 = new FakeNearDapDevice({ startInBinary: true, maxStreamVars: 32 });
            const clock32 = new FakeClock(5000);
            const tick32 = setInterval(() => clock32.advance(20), 2);
            try {
                const session = new NearDapSamplingSession({
                    port: "COM17",
                    wireless: true,
                    clock: clock32,
                    portFactory: () => dev32.createPort()
                });
                const vars40 = makeVars(40);
                session.setSamplingPlan({ graphItems: vars40, sidebarItems: vars40, graphIntervalMs: 5 });
                session.setSamplingEnabled(true);
                await session.start();
                assert.deepStrictEqual(dev32.streamStartCountsSeen, [32]);
                assert.strictEqual(dev32.streamConfig.vars.length, 32);
                const st32 = session.stats();
                assert.strictEqual(st32.nearDapMaxItems, 32);
                assert.strictEqual(st32.nearDapOverflowCount, 8);
                assert.ok(
                    st32.telemetryMetrics.some(
                        (m) => m.id === "slots" && m.value === "32/32 (+8 host)" && m.severity === "warning"
                    )
                );
                assert.ok(session._hostPolling, "overflow items must be scheduled for host polling");
                await session.stop({ discardPending: true });
            } finally {
                clearInterval(tick32);
            }

            // 3. Firmware advertising maxStreamVars=16 compiles 16 hardware slots + 24 host-polled items.
            const dev16 = new FakeNearDapDevice({ startInBinary: true, maxStreamVars: 16 });
            const clock16 = new FakeClock(5000);
            const tick16 = setInterval(() => clock16.advance(20), 2);
            try {
                const session = new NearDapSamplingSession({
                    port: "COM17",
                    wireless: true,
                    clock: clock16,
                    portFactory: () => dev16.createPort()
                });
                const vars40 = makeVars(40);
                session.setSamplingPlan({ graphItems: vars40, sidebarItems: vars40, graphIntervalMs: 5 });
                session.setSamplingEnabled(true);
                await session.start();
                assert.deepStrictEqual(dev16.streamStartCountsSeen, [16]);
                assert.strictEqual(dev16.streamConfig.vars.length, 16);
                assert.strictEqual(session.stats().nearDapMaxItems, 16);
                assert.strictEqual(session.stats().nearDapOverflowCount, 24);
                await session.stop({ discardPending: true });
            } finally {
                clearInterval(tick16);
            }
        }
    );

    await scenario(
        "NearDapSamplingSession executes zero-gap inline stream writes (1/2/4/8B + preconditions) and falls back safely on legacy firmware",
        async () => {
            const dev = new FakeNearDapDevice({
                startInBinary: true,
                features: FW_FEAT_STREAM_MEM_OP | FW_FEAT_BIN_SELF_RECOVERY,
                maxStreamVars: 48
            });
            dev.writeWord(0x20000000, 100);
            dev.writeWord(0x20000004, 0x11223344);
            dev.writeWord(0x20000008, 0x55667788);
            dev.writeWord(0x20000100, 0x20000000);
            const clock = new FakeClock(10000);
            const tick = setInterval(() => clock.advance(10), 2);
            const session = new NearDapSamplingSession({
                port: "COM17",
                wireless: true,
                clock,
                portFactory: () => dev.createPort()
            });
            try {
                session.setSamplingPlan({
                    graphItems: [{ name: "v0", address: 0x20000000, size: 4 }],
                    sidebarItems: [{ name: "v0", address: 0x20000000, size: 4 }],
                    graphIntervalMs: 1
                });
                session.setSamplingEnabled(true);
                await session.start();
                assert.strictEqual(dev.streamStopCount, 0);

                // 4B + 8B inline write with non-overlapping pointer descriptor precondition -> ZERO stream stops!
                const bytes8 = Buffer.alloc(8);
                bytes8.writeUInt32LE(0xaabbccdd, 0);
                bytes8.writeUInt32LE(0x12345678, 4);
                const res = await session.writeAndVerify(
                    [
                        { name: "v0", address: 0x20000000, bytes: Buffer.from([99, 0, 0, 0]) },
                        { name: "v8", address: 0x20000004, bytes: bytes8 }
                    ],
                    5000,
                    [{ address: 0x20000100, bytes: [0x00, 0x00, 0x00, 0x20] }]
                );
                assert.strictEqual(res.inline, true);
                assert.strictEqual(dev.streamStopCount, 0, "inline write must not stop the active hardware stream");
                assert.strictEqual(res.before[0].bytes.readUInt32LE(0), 100);
                assert.strictEqual(res.after[0].bytes.readUInt32LE(0), 99);
                assert.strictEqual(res.after[1].bytes.readUInt32LE(0), 0xaabbccdd);
                assert.strictEqual(res.after[1].bytes.readUInt32LE(4), 0x12345678);
                assert.strictEqual(session.stats().nearDapStreamStats.inlineWrites, 1);
                assert.ok(dev.inlineMemOps.some((op) => op.op === STREAM_MEM_OP_WRITE && op.addr === 0x20000000));

                // Mid-write SWD fault must NOT silently fall back or retry
                dev.failInlineWriteOnAddr = 0x20000000;
                await assert.rejects(
                    session.writeAndVerify([{ name: "v0", address: 0x20000000, bytes: Buffer.from([5, 0, 0, 0]) }]),
                    (err) => err.code === "NEARDAP_SWD_FAULT" && err.details?.resultUnknown === true
                );
                assert.strictEqual(dev.streamStopCount, 0, "mid-write fault must not blindly stop and retry");

                // Pre-write PARAM_ERR (unsupported on older firmware) falls back cleanly to stop-write-restart
                dev.failInlineWriteOnAddr = null;
                dev.failInlineMemOpStatus = STREAM_STATUS_PARAM_ERR;
                const fallbackRes = await session.writeAndVerify([
                    { name: "v0", address: 0x20000000, bytes: Buffer.from([55, 0, 0, 0]) }
                ]);
                assert.strictEqual(fallbackRes.inline, undefined);
                assert.strictEqual(dev.streamStopCount, 1, "fell back to stop-write-restart");
                assert.strictEqual(fallbackRes.after[0].bytes.readUInt32LE(0), 55);
            } finally {
                await session.stop({ discardPending: true }).catch(() => {});
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "NearDapSamplingSession honors dynamic maxStreamVars, SKIP_SWD_ERR, FAULT_ISOLATED, RING_DROP, and keepalive",
        async () => {
            const dev = new FakeNearDapDevice({
                startInBinary: true,
                wireless: false,
                features: FW_FEAT_STREAM_MEM_OP | FW_FEAT_BIN_SELF_RECOVERY | FW_FEAT_WIRED_SESSION_PAUSE,
                maxStreamVars: 24,
                faultAddresses: [0x30000000],
                lastErrVarIdx: 1,
                lastErrAck: 4,
                faultedVarMask: 1n << 1n
            });
            dev.writeWord(0x20000000, 0x11111111);
            const clock = new FakeClock(10000);
            const tick = setInterval(() => clock.advance(25), 2);
            const gaps = [];
            const errors = [];
            const session = new NearDapSamplingSession(
                {
                    port: "COM17",
                    mode: "wired",
                    clock,
                    portFactory: () => dev.createPort()
                },
                {
                    onSampleGap: (gap) => gaps.push(gap),
                    onError: (err) => errors.push(err)
                }
            );
            try {
                session.setSamplingPlan({
                    graphItems: [
                        { name: "okVar", address: 0x20000000, size: 4 },
                        { name: "badVar", address: 0x30000000, size: 4 }
                    ],
                    sidebarItems: [
                        { name: "okVar", address: 0x20000000, size: 4 },
                        { name: "badVar", address: 0x30000000, size: 4 }
                    ],
                    graphIntervalMs: 1
                });
                session.setSamplingEnabled(true);
                await session.start();

                assert.strictEqual(session.stats().nearDapMaxItems, 24, "reads maxStreamVars directly from status");
                assert.strictEqual(dev.streamConfig.flags & STREAM_FLAG_SKIP_SWD_ERR, STREAM_FLAG_SKIP_SWD_ERR);
                assert.strictEqual(dev.streamConfig.flags & STREAM_FLAG_ISOLATE_FAULT, STREAM_FLAG_ISOLATE_FAULT);
                assert.strictEqual(dev.streamConfig.keepaliveMs, 5000);
                assert.strictEqual(session.stats().nearDapLink.fwVersion, "0.4.0");
                assert.strictEqual(session.stats().nearDapLink.gitSha, "1b1e152");

                // Wired mode keepalive sends STREAM_SUBCMD_STATS periodically when clock advances past keepalive/3
                await clock.advance(1700);
                await waitFor(() => dev.streamStatsCount >= 1, 1000, "wired keepalive STREAM_STATS");

                // RING_DROP batch increments ringDrops & surfaces neardap_ring_drop sample gap
                dev.pushStreamBatch(2, 0, 1000000n, { ringDrop: true });
                await waitFor(() => session.stats().nearDapStreamStats.ringDrops === 1, 1000, "ring drop metric");
                assert.ok(gaps.some((g) => g.reason === "neardap_ring_drop"));
                assert.ok(
                    session
                        .stats()
                        .telemetryMetrics.find((m) => m.id === "stream")
                        .value.includes("drop:1")
                );

                // Firmware-side FAULT_ISOLATED reports ACK=4 without stopping stream
                dev.pushStreamBatch(2, 2, 1010000n, { faultIsolated: true, swdErr: true });
                await waitFor(() => errors.length >= 1, 1000, "SWD fault isolation error");
                await session.waitForIdle();
                assert.ok(errors.some((e) => e.message.includes("badVar") && e.message.includes("ACK=4")));
                assert.strictEqual(dev.streamStopCount, 0);

                await session.stop({ discardPending: true });
                const statsAfterStop = dev.streamStatsCount;
                await clock.advance(3500);
                assert.strictEqual(dev.streamStatsCount, statsAfterStop, "keepalive cancelled cleanly on stop");
            } finally {
                await session.stop({ discardPending: true }).catch(() => {});
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "NearDapTransport sends 10B v4 NEW_SESSION with SLE_RX_DMA+profile, rejects legacy firmware, retries AT wake, and runs scan/identify/reboot",
        async () => {
            const clock = new FakeClock(1000);
            const tick = setInterval(() => clock.advance(20), 2);
            try {
                // 1. Single 10B NEW_SESSION enables SLE_RX_DMA + passes profile="flash" (no TEMP_HOST)
                const target = new FakeNearDapDevice({
                    startInBinary: true,
                    boardMode: BIN_MODE_SLE,
                    wireless: true,
                    connInterval: 32,
                    features: FW_FEAT_SLE_RX_DMA | FW_FEAT_SESSION_PROFILE
                });
                target.activateHostDma = true;
                const reattached = new NearDapTransport({
                    port: "COM99",
                    wireless: true,
                    profile: "flash",
                    clock,
                    portFactory: () => target.createPort()
                });
                try {
                    const status = await reattached.open();
                    assert.strictEqual(status.boardMode, "SLE");
                    assert.strictEqual(status.connInterval, 12);
                    assert.ok(status.features & FW_FEAT_SLE_RX_DMA_ACTIVE);
                    assert.strictEqual(target.newSessionNonces.length, 1);
                    assert.strictEqual(target.newSessionNonces[0].length, 10);
                    assert.strictEqual(target.newSessionNonces[0][8], BIN_SESSION_FLAG_SLE_RX_DMA);
                    assert.strictEqual(target.newSessionNonces[0][9], BIN_SESSION_PROFILE_FLASH);
                } finally {
                    await reattached.close();
                }

                // 2. Wired mode with FW_FEAT_WIRED_SESSION_PAUSE sends 10B NEW_SESSION (flag=0x01, profile=0) + scan/identify/reboot
                const devWired = new FakeNearDapDevice({
                    startInBinary: true,
                    wireless: false,
                    features: FW_FEAT_WIRED_SESSION_PAUSE | FW_FEAT_SLE_RX_DMA,
                    scanTargets: [{ mac: "E2826BF1714E", rssi: -44, pinnedTo: "E2BB006329A6", ageMs: 30 }]
                });
                const tWired = new NearDapTransport({
                    port: "COM17",
                    wireless: false,
                    clock,
                    portFactory: () => devWired.createPort()
                });
                await tWired.open();
                assert.strictEqual(devWired.newSessionNonces.length, 1);
                assert.strictEqual(devWired.newSessionNonces[0].length, 10);
                assert.strictEqual(devWired.newSessionNonces[0][8], BIN_SESSION_FLAG_WIRED);
                assert.strictEqual(devWired.newSessionNonces[0][9], 0);

                const scanRes = await tWired.scanTargets({ active: true, durationMs: 400 });
                assert.strictEqual(scanRes.active, true);
                assert.strictEqual(scanRes.targets[0].mac, "E2826BF1714E");
                await tWired.identify(2500);
                assert.deepStrictEqual(devWired.identifyCalls, [2500]);
                await tWired.reboot();
                assert.strictEqual(devWired.rebootCalls, 1);
                await tWired.close();

                // 3. Outdated v2 firmware is rejected cleanly with NEARDAP_FIRMWARE_UPGRADE_REQUIRED
                const devLegacy = new FakeNearDapDevice({
                    startInBinary: true,
                    protoVer: 2,
                    wireless: false
                });
                const tLegacy = new NearDapTransport({
                    port: "COM17",
                    wireless: false,
                    clock,
                    portFactory: () => devLegacy.createPort()
                });
                await assert.rejects(tLegacy.open(), {
                    code: "NEARDAP_FIRMWARE_UPGRADE_REQUIRED",
                    i18nKey: "err.NEARDAP_FIRMWARE_UPGRADE_REQUIRED"
                });

                // 4. Firmware rejecting 10B NEW_SESSION with PARAM_ERR surfaces NEARDAP_FIRMWARE_UPGRADE_REQUIRED
                const devReject = new FakeNearDapDevice({
                    startInBinary: true,
                    wireless: false,
                    features: FW_FEAT_WIRED_SESSION_PAUSE,
                    rejectWiredSessionFlag: true
                });
                const tReject = new NearDapTransport({
                    port: "COM17",
                    wireless: false,
                    clock,
                    portFactory: () => devReject.createPort()
                });
                await assert.rejects(tReject.open(), { code: "NEARDAP_FIRMWARE_UPGRADE_REQUIRED" });

                // 5. UART framing-error AT wake retry recovers when the first AT+E5ROLE? receives no response
                const devWake = new FakeNearDapDevice({
                    startInBinary: false,
                    wireless: true,
                    dropFirstAtQueries: 1
                });
                const tWake = new NearDapTransport({
                    port: "COM17",
                    wireless: true,
                    clock,
                    portFactory: () => devWake.createPort()
                });
                const wakeStatus = await tWake.open();
                assert.strictEqual(wakeStatus.localMac, "E2BB006329A6");
                await tWake.close();
            } finally {
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "NearDapSamplingSession sets STREAM_FLAG_AUTO_MAX_RATE for unlimited, bounds host-hold backlog, and avoids duplicate stop retries",
        async () => {
            const clock = new FakeClock(1000);
            const tick = setInterval(() => clock.advance(50), 2);
            try {
                // 1. Unlimited mode passes STREAM_FLAG_AUTO_MAX_RATE and respects setHostHold()
                const devSafe = new FakeNearDapDevice({
                    startInBinary: true,
                    wireless: true,
                    features: FW_FEAT_WIRED_SESSION_PAUSE | FW_FEAT_HIGH_RATE_STOP_SAFE | FW_FEAT_STREAM_AUTO_RATE
                });
                const deliveredBatches = [];
                const gaps = [];
                const sSafe = new NearDapSamplingSession(
                    {
                        port: "COM17",
                        wireless: true,
                        clock,
                        portFactory: () => devSafe.createPort()
                    },
                    {
                        onSampleFrames: (frames) => deliveredBatches.push(frames.length),
                        onSampleGap: (gap) => gaps.push(gap)
                    }
                );
                sSafe.setSamplingPlan({
                    graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
                    sidebarItems: [],
                    graphIntervalMs: 1,
                    unlimited: true
                });
                await sSafe.start();
                sSafe.setSamplingEnabled(true);
                await sSafe.waitForIdle();
                assert.strictEqual(devSafe.streamConfig.rateHz, 25000);
                assert.ok((devSafe.streamConfig.flags & STREAM_FLAG_AUTO_MAX_RATE) !== 0);

                devSafe.pushStreamBatch(4, 0, 1000n);
                await waitFor(() => deliveredBatches.length === 1);
                sSafe.setHostHold(true);
                devSafe.pushStreamBatch(4, 4, 2000n); // dropped while host is backed up
                await new Promise((r) => setTimeout(r, 15));
                assert.strictEqual(deliveredBatches.length, 1);

                sSafe.setHostHold(false);
                devSafe.pushStreamBatch(4, 8, 3000n);
                await waitFor(() => deliveredBatches.length === 2);
                assert.strictEqual(gaps.length, 1);
                assert.strictEqual(gaps[0].reason, "neardap_sample_gap");
                assert.strictEqual(gaps[0].droppedFrames, 4);
                assert.strictEqual(sSafe.stats().nearDapStreamStats.seqGaps, 0);
                await sSafe.stop({ discardPending: true });

                // 2. Timed-out STREAM_STOP clears _streamActive so close() does not retry stop again or hang on disconnect
                const devHung = new FakeNearDapDevice({
                    startInBinary: true,
                    wireless: true,
                    dropStreamStop: true
                });
                const sHung = new NearDapSamplingSession({
                    port: "COM17",
                    wireless: true,
                    clock,
                    portFactory: () => devHung.createPort()
                });
                sHung.setSamplingPlan({
                    graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
                    sidebarItems: [],
                    graphIntervalMs: 10
                });
                await sHung.start();
                sHung.setSamplingEnabled(true);
                await sHung.waitForIdle();
                assert.strictEqual(await sHung.stop(), true);
                assert.strictEqual(
                    devHung.streamStopCount,
                    4,
                    "stop() tries 3 attempts + 1 bounded STATS-verified retry, never doubled by close()"
                );
                assert.ok(devHung.streamStatsCount >= 1, "timed-out STOP reconciles via STATS first");
                assert.strictEqual(sHung.lastCloseInfo?.streamStopFailed, true);
                assert.strictEqual(sHung.lastStopError?.code, "NEARDAP_TIMEOUT");
                assert.strictEqual(sHung.lastCloseInfo?.exitAck, true);
                assert.strictEqual(devHung.dapDisconnectSeen, false, "skips DAP_Disconnect when STREAM_STOP timed out");
            } finally {
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "NearDapSwd._writeSingleScalar reads DP_CTRL_STAT (index 1) rather than DP_RDBUFF (index 0)",
        async () => {
            let clearCount = 0;
            let rdbuffVal = 0xdead0020; // bit 5 set (would falsely trigger STICKYERR if misread)
            let ctrlStatVal = 0xf0000000; // STICKYERR clear
            const transport = {
                packetSize: 512,
                async dapExchange(req) {
                    if (req[0] === 0x08) {
                        clearCount++;
                        return Buffer.from([0x08, 0x00]);
                    }
                    if (req[0] === 0x05) {
                        const count = req[2];
                        let idx = 3;
                        const reads = [];
                        for (let i = 0; i < count; i++) {
                            const op = req[idx++];
                            const isAp = (op & 0x01) !== 0;
                            const isRead = (op & 0x02) !== 0;
                            const reg = op & 0x0c;
                            if (!isRead) idx += 4;
                            else if (!isAp && reg === 0x0c) reads.push(rdbuffVal);
                            else if (!isAp && reg === 0x04) reads.push(ctrlStatVal);
                            else reads.push(0);
                        }
                        const rsp = Buffer.alloc(3 + reads.length * 4);
                        rsp[0] = 0x05;
                        rsp[1] = count;
                        rsp[2] = 0x01;
                        reads.forEach((w, i) => rsp.writeUInt32LE(w >>> 0, 3 + i * 4));
                        return rsp;
                    }
                    return Buffer.from([req[0], 0x00]);
                }
            };
            const swd = new CmsisDapSwd(transport);
            swd.connected = true;

            // RDBUFF bit5=1 with clean CTRL_STAT must succeed.
            await swd.writeMemory(0x20000000, Buffer.from([1, 2, 3, 4]), 0);
            assert.strictEqual(clearCount, 0);

            // RDBUFF bit5=0 with CTRL_STAT STICKYERR=1 must reject and clear sticky errors.
            rdbuffVal = 0x00000000;
            ctrlStatVal = 0xf0000020;
            await assert.rejects(swd.writeMemory(0x20000000, Buffer.from([5, 6, 7, 8]), 0), {
                code: "SWD_WRITE_FAILED"
            });
            assert.strictEqual(clearCount, 2, "sticky errors cleared on fault and catch");
        }
    );

    await scenario(
        "Serial port whitelist blocks unsafe paths, Win32 pins overlapped TX buffer, and Linux handles TIOCEXCL and disconnect",
        async () => {
            // Whitelist validation
            assert.strictEqual(normalizeSerialPortName("COM17"), "COM17");
            assert.strictEqual(normalizeSerialPortName("\\\\.\\COM17"), "\\\\.\\COM17");
            assert.strictEqual(normalizeSerialPortName("auto"), "auto");
            assert.strictEqual(normalizeSerialPortName("auto", { allowAuto: false }), "");
            assert.strictEqual(normalizeSerialPortName("/dev/ttyUSB0"), "/dev/ttyUSB0");
            assert.strictEqual(normalizeSerialPortName("/dev/ttyACM1"), "/dev/ttyACM1");
            assert.strictEqual(
                normalizeSerialPortName("/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0"),
                "/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0"
            );
            for (const bad of [
                "\\\\.\\PhysicalDrive0",
                "\\\\.\\pipe\\secret",
                "COM0",
                "/dev/sda",
                "/etc/passwd",
                "/dev/serial/by-id/../../sda",
                "C:\\Windows\\System32\\cmd.exe"
            ]) {
                assert.strictEqual(normalizeSerialPortName(bad), "", `must reject ${bad}`);
                assert.throws(() => validateSerialPort(bad, "Near-DAP serial"), { code: "INVALID_CONFIG_VALUE" });
            }
            assert.throws(() => win32DevicePath("auto"), { code: "SERIAL_IO" });
            assert.throws(() => win32DevicePath("\\\\.\\PhysicalDrive0"), { code: "SERIAL_IO" });
            assert.throws(() => linuxDevicePath("auto"), { code: "SERIAL_IO" });
            assert.throws(() => linuxDevicePath("/dev/sda"), { code: "SERIAL_IO" });

            // Win32 overlapped TX pins _txBufRef until GetOverlappedResult finishes.
            let pinnedDuringOverlapped = null;
            let winPortRef = null;
            const winApi = {
                CreateFileW: () => 11n,
                CloseHandle: () => 1,
                CreateEventW: () => 22n,
                ResetEvent: () => 1,
                GetCommState: () => 1,
                SetCommState: () => 1,
                SetCommTimeouts: () => 1,
                SetCommMask: () => 1,
                SetupComm: () => 1,
                PurgeComm: () => 1,
                CancelIoEx: () => 1,
                ReadFile: () => 1,
                WriteFile: (_h, _buf, _len, _written, _ov) => 0,
                GetLastError: () => 997,
                GetOverlappedResult: {
                    async: (_h, _ov, countBuf, _wait, cb) => {
                        pinnedDuringOverlapped = winPortRef?._txBufRef;
                        countBuf.writeUInt32LE(4, 0);
                        setImmediate(() => cb(null, 1));
                    }
                },
                winmm: null
            };
            winPortRef = new Win32SerialPort("COM17", 2000000, { api: winApi });
            await winPortRef.write(Buffer.from([1, 2, 3, 4]));
            assert.ok(Buffer.isBuffer(pinnedDuringOverlapped), "_txBufRef must stay pinned across async wait");
            assert.strictEqual(winPortRef._txBufRef, null, "_txBufRef cleared after write completes");
            await winPortRef.close();

            // Linux TIOCEXCL lock, TIOCNXCL unlock, POLLHUP disconnect, and read EOF detection.
            const ioctlReqs = [];
            let pollMode = "hup";
            const linuxApi = {
                koffi: { errno: () => 0 },
                open: () => 9,
                close: () => 0,
                ioctlPtr: () => 0,
                ioctlInt: (_fd, req) => {
                    ioctlReqs.push(req);
                    return 0;
                },
                poll: {
                    async: (pfd, _n, _ms, cb) => {
                        if (pollMode === "hup") {
                            pfd.writeUInt16LE(0x0010, 6); // POLLHUP
                        } else {
                            pfd.writeUInt16LE(0x0001, 6); // POLLIN
                        }
                        setImmediate(() => cb(null, 1));
                    }
                },
                read: () => 0, // EOF on USB unplug
                write: { async: (_fd, _buf, len, cb) => setImmediate(() => cb(null, len)) }
            };
            const lPort = new LinuxSerialPort("/dev/ttyUSB0", 2000000, { api: linuxApi });
            assert.ok(ioctlReqs.includes(0x540c), "TIOCEXCL issued on open");
            await assert.rejects(lPort.readSome(64), { code: "SERIAL_IO" });
            pollMode = "eof";
            await assert.rejects(lPort.readSome(64), { code: "SERIAL_IO" });
            await lPort.close();
            assert.ok(ioctlReqs.includes(0x540d), "TIOCNXCL issued on close");
        }
    );

    await scenario(
        "NearDapSamplingSession._withSwdBus preserves writeAndVerify results if stream resume fails and emits pause gap",
        async () => {
            const dev = new FakeNearDapDevice({ startInBinary: true, wireless: true });
            const clock = new FakeClock(1000);
            const tick = setInterval(() => clock.advance(10), 2);
            const gaps = [];
            const disconnects = [];
            try {
                const session = new NearDapSamplingSession(
                    { port: "COM17", wireless: true, clock, portFactory: () => dev.createPort() },
                    {
                        onSampleGap: (gap) => gaps.push(gap),
                        onDisconnect: (err) => disconnects.push(err)
                    }
                );
                session.setSamplingPlan({
                    graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
                    sidebarItems: [],
                    graphIntervalMs: 10
                });
                await session.start();
                session.setSamplingEnabled(true);
                await session.waitForIdle();

                // 1. Normal pause/resume during SWD bus write emits neardap_swd_bus_pause gap.
                const okWrite = await session.writeAndVerify([
                    { name: "a", address: 0x20000000, bytes: Buffer.from([7, 0, 0, 0]) }
                ]);
                assert.strictEqual(okWrite.after[0].bytes.readUInt32LE(0), 7);
                assert.ok(gaps.some((g) => g.reason === "neardap_swd_bus_pause"));
                assert.strictEqual(disconnects.length, 0);

                // 2. If resuming stream fails after writeAndVerify succeeds, write result is preserved and onDisconnect fires.
                const origStreamStart = session.transport.streamStart.bind(session.transport);
                session.transport.streamStart = async () => {
                    throw Object.assign(new Error("Resume stream failed"), { code: "NEARDAP_TIMEOUT" });
                };
                const res = await session.writeAndVerify([
                    { name: "a", address: 0x20000000, bytes: Buffer.from([9, 0, 0, 0]) }
                ]);
                session.transport.streamStart = origStreamStart;
                assert.strictEqual(res.after[0].bytes.readUInt32LE(0), 9);
                assert.strictEqual(disconnects.length, 1);
                assert.strictEqual(disconnects[0].code, "NEARDAP_TIMEOUT");
                await session.stop({ discardPending: true });
            } finally {
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "NearDapSwd sets idle_cycles=2, session omits AUTO_ATTACH when attached, and transport serializes wired stream control",
        async () => {
            const dev = new FakeNearDapDevice({
                startInBinary: true,
                wireless: false,
                features: FW_FEAT_STREAM_MEM_OP | FW_FEAT_BIN_SELF_RECOVERY | FW_FEAT_WIRED_SESSION_PAUSE,
                transientInlineReadFails: 1
            });
            const clock = new FakeClock(1000);
            const tick = setInterval(() => clock.advance(10), 2);
            try {
                const session = new NearDapSamplingSession({
                    port: "COM17",
                    mode: "wired",
                    wireless: false,
                    clock,
                    portFactory: () => dev.createPort()
                });
                session.setSamplingPlan({
                    graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
                    sidebarItems: [],
                    graphIntervalMs: 5
                });
                session.setSamplingEnabled(true);
                await session.start();

                assert.deepStrictEqual(
                    dev.transferConfigIdleCycles,
                    [2],
                    "NearDapSwd configures 2 SWD idle cycles for SW-DP v2 targets"
                );
                assert.strictEqual(
                    dev.streamConfig.flags & STREAM_FLAG_AUTO_ATTACH,
                    0,
                    "attached SWD session omits STREAM_FLAG_AUTO_ATTACH so firmware preserves idle_cycles"
                );

                // Concurrent keepalive streamTargetStats + inline writeAndVerify serialize over _ctrlQueue cleanly,
                // and a single transient non-FAULT inline read glitch (ACK=6) is retried automatically.
                const [statsRes, writeRes] = await Promise.all([
                    session.transport.streamTargetStats(),
                    session.writeAndVerify([{ name: "a", address: 0x20000000, bytes: Buffer.from([42, 0, 0, 0]) }])
                ]);
                assert.strictEqual(statsRes.status, 0);
                assert.strictEqual(writeRes.inline, true);
                assert.strictEqual(writeRes.after[0].bytes.readUInt32LE(0), 42);
                assert.strictEqual(dev.transientInlineReadFails, 0);
                await session.stop({ discardPending: true });
            } finally {
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "NearDapSwd.readRanges packs disjoint runs into minimal DAP_Transfer packets without bridging unread gaps",
        async () => {
            const dev = new FakeNearDapDevice({ startInBinary: true, wireless: false });
            // Populate memory across a 1 KiB boundary and leave a faulting word between two ranges.
            dev.writeWord(0x20000000, 0x11223344);
            dev.writeWord(0x20000004, 0x55667788);
            dev.faultAddresses.add(0x20000008); // Unread gap between 0x20000000..08 and 0x2000000c
            dev.writeWord(0x2000000c, 0x99aabbcc);
            dev.writeWord(0x200003fc, 0xdeadbeef);
            dev.writeWord(0x20000400, 0xcafebabe);

            const clock = new FakeClock(1000);
            const tick = setInterval(() => clock.advance(10), 2);
            try {
                const transport = new NearDapTransport({
                    port: "COM17",
                    wireless: false,
                    clock,
                    portFactory: () => dev.createPort()
                });
                await transport.open();
                const swd = new CmsisDapSwd(transport);
                await swd.connect(8000000, 0);

                let dapCalls = 0;
                const origExchange = transport.dapExchange.bind(transport);
                transport.dapExchange = async (...args) => {
                    dapCalls++;
                    return origExchange(...args);
                };

                const blocks = await swd.readRanges([
                    { address: 0x20000001, size: 5 }, // Unaligned across 0x20000000..0x20000007
                    { address: 0x2000000d, size: 2 }, // Disjoint across faulting 0x20000008
                    { address: 0x200003fe, size: 4 } // Crosses 1 KiB ADIv5 boundary 0x20000400
                ]);
                assert.strictEqual(dapCalls, 1, "all runs pack into one DAP_Transfer round trip");
                assert.deepStrictEqual(blocks[0], Buffer.from([0x33, 0x22, 0x11, 0x88, 0x77]));
                assert.deepStrictEqual(blocks[1], Buffer.from([0xbb, 0xaa]));
                assert.deepStrictEqual(blocks[2], Buffer.from([0xad, 0xde, 0xbe, 0xba]));
                assert.ok(!dev.swdReadsSeen.includes(0x20000008), "must never bridge across unread gaps");

                // Verify faulting range throws SWD_FAULT and clears sticky errors.
                await assert.rejects(() => swd.readRanges([{ address: 0x20000008, size: 4 }]), {
                    code: "SWD_FAULT"
                });
                // Subsequent valid range read succeeds cleanly after sticky error recovery.
                const recovered = await swd.readRanges([{ address: 0x20000000, size: 4 }]);
                assert.strictEqual(recovered[0].readUInt32LE(0), 0x11223344);
                await transport.close();
            } finally {
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "Hybrid host-poll hot-updates without stream restart, prefetches runtime objects, and prioritizes inline writes",
        async () => {
            const dev = new FakeNearDapDevice({
                startInBinary: true,
                wireless: false,
                features: FW_FEAT_STREAM_MEM_OP | FW_FEAT_BIN_SELF_RECOVERY | FW_FEAT_WIRED_SESSION_PAUSE
            });
            // Build a small runtime struct: root { a: u32, p: *Node } where Node { x: u32, y: u32 }
            dev.writeWord(0x20000000, 0x12345678); // uwTick (hardware stream var)
            dev.writeWord(0x20000100, 0x0000000a); // root.a = 10
            dev.writeWord(0x20000104, 0x20000200); // root.p -> 0x20000200
            dev.writeWord(0x20000200, 0x00000064); // node.x = 100
            dev.writeWord(0x20000204, 0x000000c8); // node.y = 200
            dev.writeWord(0x20000300, 0x00000007); // writable variable

            const runtimeLayout = {
                root: 3,
                types: [
                    { kind: "scalar", watchType: "u32", typeName: "uint32_t", byteSize: 4 },
                    {
                        kind: "class",
                        typeName: "Node",
                        byteSize: 8,
                        fields: [
                            { name: "x", offset: 0, type: 0 },
                            { name: "y", offset: 4, type: 0 }
                        ]
                    },
                    { kind: "pointer", typeName: "Node *", byteSize: 4, target: 1, pointerTarget: "data" },
                    {
                        kind: "class",
                        typeName: "Root",
                        byteSize: 8,
                        fields: [
                            { name: "a", offset: 0, type: 0 },
                            { name: "p", offset: 4, type: 2 }
                        ]
                    }
                ]
            };
            const ramRanges = [{ start: 0x20000000, end: 0x20001000 }];
            const makeRootItem = (expanded) => ({
                name: "g_root",
                address: 0x20000100,
                size: 8,
                runtimeLayout,
                runtimeExpanded: expanded,
                runtimeRanges: ramRanges,
                runtimeWriteRanges: ramRanges
            });
            const tickItem = { name: "uwTick", address: 0x20000000, size: 4 };

            const clock = new FakeClock(1000);
            const tick = setInterval(() => clock.advance(10), 2);
            const trees = [];
            let session;
            try {
                session = new NearDapSamplingSession(
                    {
                        port: "COM17",
                        mode: "wired",
                        wireless: false,
                        clock,
                        portFactory: () => dev.createPort()
                    },
                    {
                        onSampleFrames: (frames) => {
                            for (const frame of frames) {
                                for (const s of frame.samples || []) {
                                    if (s.name === "g_root" && s.runtimeTree) trees.push(s.runtimeTree);
                                }
                            }
                        }
                    }
                );
                await session.start();

                let streamStarts = 0;
                let streamStops = 0;
                let dapCalls = 0;
                const origStart = session.transport.streamStart.bind(session.transport);
                const origStop = session.transport.streamStop.bind(session.transport);
                const origDap = session.transport.dapExchange.bind(session.transport);
                session.transport.streamStart = async (...args) => {
                    streamStarts++;
                    return origStart(...args);
                };
                session.transport.streamStop = async (...args) => {
                    streamStops++;
                    return origStop(...args);
                };
                session.transport.dapExchange = async (...args) => {
                    dapCalls++;
                    return origDap(...args);
                };

                // Cold start with stream var + collapsed runtime root
                session.setSamplingPlan({
                    graphItems: [tickItem],
                    sidebarItems: [makeRootItem([""])],
                    graphIntervalMs: 5
                });
                session.setSamplingEnabled(true);
                await waitFor(() => trees.length >= 1, 1000, "initial host poll sample");
                await session.waitForIdle();

                // Hot-expand `.p` and `.p.value`: stream config is unchanged so _reconfigureSampling
                // must NOT stop/restart the stream before polling, and the expanded tree arrives immediately.
                const startsBefore = streamStarts;
                const stopsBefore = streamStops;
                const countBefore = trees.length;
                const nowBefore = clock.now();
                session.setSamplingPlan({
                    graphItems: [tickItem],
                    sidebarItems: [makeRootItem(["", ".p", ".p.value"])],
                    graphIntervalMs: 5
                });
                await waitFor(() => trees.length > countBefore, 1000, "expanded runtime sample");
                await session.waitForIdle();
                assert.strictEqual(
                    streamStops - stopsBefore,
                    1,
                    "only the single host-poll SWD pause stops the stream (no redundant reconfigure restart)"
                );
                assert.strictEqual(streamStarts - startsBefore, 1);
                assert.ok(
                    clock.now() - nowBefore < 250,
                    "expanded runtime poll runs immediately instead of waiting 500ms"
                );

                const expandedTree = trees.at(-1);
                const ptrNode = expandedTree.members.find((m) => m.name === "p");
                const targetMembers = ptrNode?.members?.[0]?.members || [];
                assert.strictEqual(targetMembers.length, 2, "followed pointer target fields decoded");
                assert.strictEqual(targetMembers.find((m) => m.name === "x")?.value, 100);
                assert.strictEqual(targetMembers.find((m) => m.name === "y")?.value, 200);

                // Next steady-state cycle uses warm prefetch + readMany (<= 2 DAP calls total: prefetch + verify).
                const steadyDapBefore = dapCalls;
                const steadyCountBefore = trees.length;
                await waitFor(() => trees.length > steadyCountBefore, 2000, "prefetched steady-state sample");
                await session.waitForIdle();
                assert.ok(
                    dapCalls - steadyDapBefore <= 3,
                    `expected warm prefetch + batched verify in <= 3 DAP calls, got ${dapCalls - steadyDapBefore}`
                );

                // Write priority: when a write is pending as host-poll fires, inline write runs without waiting.
                const writeRes = await session.writeAndVerify([
                    { name: "writable", address: 0x20000300, bytes: Buffer.from([99, 0, 0, 0]) }
                ]);
                assert.strictEqual(writeRes.inline, true);
                assert.strictEqual(writeRes.after[0].bytes.readUInt32LE(0), 99);

                // invalidateTarget() clears cached runtime plans cleanly.
                assert.ok(session._runtimePlans.size > 0);
                session.invalidateTarget();
                assert.strictEqual(session._runtimePlans.size, 0);

                await session.stop({ discardPending: true });
                session = null;
            } finally {
                if (session) await session.stop({ discardPending: true }).catch(() => {});
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "Inline STREAM_SUBCMD_MEM_OP_BATCH (0x05) executes peripheral reads and atomic EXPECT+WRITE+READBACK without stopping stream",
        async () => {
            for (const mode of ["wired", "sle"]) {
                const dev = new FakeNearDapDevice({
                    startInBinary: true,
                    wireless: mode === "sle",
                    advertiseExtendedStatus: true,
                    features: FW_FEAT_STREAM_MEM_OP | FW_FEAT_STREAM_MEM_BATCH | FW_FEAT_BIN_SELF_RECOVERY
                });
                dev.writeWord(0x40020000, 0x11223344);
                dev.writeWord(0x40020004, 0x55667788);
                dev.writeWord(0x40020400, 0xaabbccdd);
                dev.memory.set(0x40020408, 0x5a);
                dev.memory.set(0x4002040a, 0x34);
                dev.memory.set(0x4002040b, 0x12);

                const session = new NearDapSamplingSession({
                    port: "COM17",
                    mode,
                    wireless: mode === "sle",
                    portFactory: () => dev.createPort()
                });
                try {
                    await session.start();
                    session.setSamplingPlan({
                        graphItems: [{ name: "v0", address: 0x20000000, size: 4 }],
                        graphIntervalMs: 10
                    });
                    session.setSamplingEnabled(true);
                    await session.waitForIdle();
                    assert.ok(session._stream, `${mode}: hardware stream should be running`);

                    // 1) 5 disjoint mixed-width registers execute in 1 single inline batch packet with 0 stream stops.
                    const readRes = await session.peripheralTransaction({
                        reads: [
                            { address: 0x40020000, size: 4 },
                            { address: 0x40020004, size: 4 },
                            { address: 0x40020400, size: 4 },
                            { address: 0x40020408, size: 1 },
                            { address: 0x4002040a, size: 2 }
                        ]
                    });
                    assert.strictEqual(dev.streamStopCount, 0, `${mode}: inline batch read must not stop stream`);
                    assert.strictEqual(dev.inlineBatchCalls.length, 1);
                    assert.deepStrictEqual(readRes.reads, [
                        [0x44, 0x33, 0x22, 0x11],
                        [0x88, 0x77, 0x66, 0x55],
                        [0xdd, 0xcc, 0xbb, 0xaa],
                        [0x5a],
                        [0x34, 0x12]
                    ]);

                    // 2) Atomic EXPECT + WRITE + READBACK executes in 1 single inline batch packet with 0 stream stops.
                    const writeRes = await session.peripheralTransaction({
                        writes: [
                            {
                                address: 0x40020000,
                                size: 4,
                                expected: [0x44, 0x33, 0x22, 0x11],
                                bytes: [0x78, 0x56, 0x34, 0x12]
                            }
                        ]
                    });
                    assert.strictEqual(dev.streamStopCount, 0, `${mode}: inline batch write must not stop stream`);
                    assert.strictEqual(dev.inlineBatchCalls.length, 2);
                    assert.strictEqual(dev.readWord(0x40020000), 0x12345678);
                    assert.deepStrictEqual(writeRes.writes, [{ bytesWritten: 4, readBack: [0x78, 0x56, 0x34, 0x12] }]);

                    // 3) EXPECT mismatch aborts before WRITE and reports PERIPHERAL_VALUE_CHANGED cleanly.
                    await assert.rejects(
                        session.peripheralTransaction({
                            writes: [
                                {
                                    address: 0x40020000,
                                    size: 4,
                                    expected: [0, 0, 0, 0],
                                    bytes: [0xff, 0xff, 0xff, 0xff]
                                }
                            ]
                        }),
                        (err) =>
                            err.code === "PERIPHERAL_VALUE_CHANGED" &&
                            err.details?.writeAcknowledged === false &&
                            err.details?.resultUnknown === false
                    );
                    assert.strictEqual(dev.readWord(0x40020000), 0x12345678, "EXPECT mismatch must not modify target");

                    // 4) Write bus fault (STICKYERR -> completedCount=1) reports NEARDAP_WRITE_FAILED with resultUnknown=true.
                    dev.failInlineWriteOnAddr = 0x40020000;
                    await assert.rejects(
                        session.peripheralTransaction({
                            writes: [
                                {
                                    address: 0x40020000,
                                    size: 4,
                                    expected: [0x78, 0x56, 0x34, 0x12],
                                    bytes: [1, 0, 0, 0]
                                }
                            ]
                        }),
                        (err) =>
                            err.code === "NEARDAP_WRITE_FAILED" &&
                            err.details?.writeAcknowledged === false &&
                            err.details?.resultUnknown === true
                    );
                    dev.failInlineWriteOnAddr = null;

                    // 5) Readback fault after successful write (completedCount=2) preserves write & reports readBackError.
                    dev.failInlineBatchReadbackOnAddr = 0x40020000;
                    const rbErrRes = await session.peripheralTransaction({
                        writes: [
                            {
                                address: 0x40020000,
                                size: 4,
                                expected: [0x78, 0x56, 0x34, 0x12],
                                bytes: [0xaa, 0xbb, 0xcc, 0xdd]
                            }
                        ]
                    });
                    assert.strictEqual(dev.readWord(0x40020000), 0xddccbbaa);
                    assert.strictEqual(rbErrRes.writes[0].bytesWritten, 4);
                    assert.ok(typeof rbErrRes.writes[0].readBackError === "string");
                    assert.strictEqual(dev.streamStopCount, 0);
                } finally {
                    await session.stop({ discardPending: true });
                }
            }
        }
    );

    await scenario(
        "Legacy 0x05 rejection downgrades to 0x04 inline peripheral ops, and >6 reads use batched swd.readItems",
        async () => {
            const dev = new FakeNearDapDevice({
                startInBinary: true,
                wireless: false,
                advertiseExtendedStatus: true,
                features: FW_FEAT_STREAM_MEM_OP | FW_FEAT_STREAM_MEM_BATCH,
                rejectBatchAsLegacy: true,
                pushFinalOnStop: false,
                stopSamplesCaptured: 0,
                stopBatchesSent: 0
            });
            for (let i = 0; i < 8; i++) dev.writeWord(0x40020000 + i * 8, 0x100 + i);
            const session = new NearDapSamplingSession({
                port: "COM17",
                mode: "wired",
                wireless: false,
                portFactory: () => dev.createPort()
            });
            try {
                await session.start();
                session.setSamplingPlan({
                    graphItems: [{ name: "v0", address: 0x20000000, size: 4 }],
                    graphIntervalMs: 10
                });
                session.setSamplingEnabled(true);
                await session.waitForIdle();

                // First call probes 0x05 -> 2-byte PARAM_ERR -> latches _inlineMemBatchSupported=false -> uses 0x04!
                const smallRead = await session.peripheralTransaction({
                    reads: [
                        { address: 0x40020000, size: 4 },
                        { address: 0x40020008, size: 4 }
                    ]
                });
                assert.strictEqual(session._inlineMemBatchSupported, false);
                assert.strictEqual(dev.streamStopCount, 0, "small read falls back to inline 0x04 without stopping");
                assert.strictEqual(dev.inlineMemOps.length, 2);
                assert.deepStrictEqual(smallRead.reads, [
                    [0x00, 0x01, 0x00, 0x00],
                    [0x01, 0x01, 0x00, 0x00]
                ]);

                // Write still uses inline 0x04 without stopping the stream.
                const inlineWrite = await session.peripheralTransaction({
                    writes: [
                        {
                            address: 0x40020000,
                            size: 4,
                            expected: [0x00, 0x01, 0x00, 0x00],
                            bytes: [0x22, 0x02, 0x00, 0x00]
                        }
                    ]
                });
                assert.strictEqual(dev.streamStopCount, 0);
                assert.deepStrictEqual(inlineWrite.writes, [{ bytesWritten: 4, readBack: [0x22, 0x02, 0x00, 0x00] }]);

                // >6 disjoint reads fall through to _withSwdBus and pack all 8 reads into 1 single DAP_Transfer!
                const dapBefore = dev.dapTransferCalls;
                const bigRead = await session.peripheralTransaction({
                    reads: Array.from({ length: 8 }, (_, i) => ({ address: 0x40020000 + i * 8, size: 4 }))
                });
                assert.strictEqual(dev.streamStopCount, 1);
                assert.strictEqual(
                    dev.dapTransferCalls - dapBefore,
                    1,
                    "8 disjoint registers pack into 1 single DAP_Transfer packet"
                );
                assert.strictEqual(bigRead.reads.length, 8);
                assert.deepStrictEqual(bigRead.reads[0], [0x22, 0x02, 0x00, 0x00]);
                assert.deepStrictEqual(bigRead.reads[7], [0x07, 0x01, 0x00, 0x00]);
            } finally {
                await session.stop({ discardPending: true });
            }
        }
    );

    await scenario(
        "NearDapSwd preserves STM32H750 CSW protection bits, packs disjoint readItems, and detects STICKYERR",
        async () => {
            // 1) AP_CSW = 0x00000040 (DeviceEn only, missing MasterType/HPROT) falls back to CSW_DEFAULT_BASE (0x23000000).
            const devH7 = new FakeNearDapDevice({ startInBinary: true, wireless: false, initialCsw: 0x00000040 });
            const trH7 = new NearDapTransport({
                port: "COM17",
                wireless: false,
                portFactory: () => devH7.createPort()
            });
            try {
                await trH7.open();
                const swd = new CmsisDapSwd(trH7);
                const conn = await swd.connect(8000000, 0);
                assert.strictEqual(conn.cswBase, 0x23000000);

                // Seed 12 disjoint mixed-width registers across 2 peripherals.
                devH7.writeWord(0x40020000, 0x11111111);
                devH7.writeWord(0x40020004, 0x22222222);
                devH7.writeWord(0x40020008, 0x33333333);
                devH7.memory.set(0x40020010, 0xab);
                devH7.memory.set(0x40020012, 0xef);
                devH7.memory.set(0x40020013, 0xbe);
                devH7.writeWord(0x58020000, 0x44444444);
                devH7.writeWord(0x58020004, 0x55555555);
                const items = [
                    { address: 0x40020000, size: 4 },
                    { address: 0x40020004, size: 4 },
                    { address: 0x40020008, size: 4 },
                    { address: 0x40020010, size: 1 },
                    { address: 0x40020012, size: 2 },
                    { address: 0x58020000, size: 4 },
                    { address: 0x58020004, size: 4 }
                ];
                const beforeCalls = devH7.dapTransferCalls;
                const bufs = await swd.readItems(items, 0);
                assert.strictEqual(devH7.dapTransferCalls - beforeCalls, 1, "all runs pack into 1 DAP_Transfer");
                assert.strictEqual(bufs[0].readUInt32LE(0), 0x11111111);
                assert.strictEqual(bufs[1].readUInt32LE(0), 0x22222222);
                assert.strictEqual(bufs[2].readUInt32LE(0), 0x33333333);
                assert.strictEqual(bufs[3][0], 0xab);
                assert.strictEqual(bufs[4].readUInt16LE(0), 0xbeef);
                assert.strictEqual(bufs[5].readUInt32LE(0), 0x44444444);
                assert.strictEqual(bufs[6].readUInt32LE(0), 0x55555555);

                // STICKYERR set in trailing DP_CTRL_STAT fails cleanly with SWD_FAULT.
                devH7.ctrlStatOverride = 0xf0000020;
                await assert.rejects(swd.readItems([{ address: 0x40020000, size: 4 }], 0), {
                    code: "SWD_FAULT"
                });
            } finally {
                await trH7.close();
            }

            // 2) AP_CSW = 0xA3000042 preserves MasterType/HPROT/DbgSwEnable bits (0xA3000040).
            const devKeep = new FakeNearDapDevice({ startInBinary: true, wireless: false, initialCsw: 0xa3000042 });
            const trKeep = new NearDapTransport({
                port: "COM17",
                wireless: false,
                portFactory: () => devKeep.createPort()
            });
            try {
                await trKeep.open();
                const swd = new CmsisDapSwd(trKeep);
                const conn = await swd.connect(8000000, 0);
                assert.strictEqual(conn.cswBase, 0xa3000040);
            } finally {
                await trKeep.close();
            }
        }
    );

    await scenario(
        "Stream stop skips 120 ms FINAL wait when firmware sent 0 samples or all batches already arrived, and peripheral writes prioritize queue",
        async () => {
            const clock = new FakeClock();
            const dev = new FakeNearDapDevice({
                startInBinary: true,
                wireless: false,
                pushFinalOnStop: false,
                stopSamplesCaptured: 0,
                stopBatchesSent: 0
            });
            const session = new NearDapSamplingSession({
                port: "COM17",
                mode: "wired",
                wireless: false,
                clock,
                portFactory: () => dev.createPort()
            });
            try {
                await session.start();
                session.setSamplingPlan({
                    graphItems: [{ name: "v0", address: 0x20000000, size: 4 }],
                    graphIntervalMs: 10
                });
                session.setSamplingEnabled(true);
                await session.waitForIdle();

                // 0 samples captured & 0 batches sent -> _stopStreamLocked finishes immediately without advancing clock 120 ms.
                const t0 = clock.now();
                await session._stopStreamLocked({ discardPending: false, drainTimeoutMs: 120 });
                assert.strictEqual(clock.now() - t0, 0, "0-sample stream stop must not sleep 120 ms");

                // Restart stream, deliver 1 batch, then report batchesSent=1 -> skips 120 ms wait too.
                await session._startStreamLocked();
                dev.stopSamplesCaptured = 10;
                dev.stopBatchesSent = 1;
                dev.pushStreamBatch(2, 0, 1000000n, { final: false });
                await waitFor(() => (session._stream?.receivedBatches || 0) >= 1, 1000, "receive stream batch");
                const t1 = clock.now();
                await session._stopStreamLocked({ discardPending: false, drainTimeoutMs: 120 });
                assert.strictEqual(clock.now() - t1, 0, "already-drained stream stop must not sleep 120 ms");

                // peripheralTransaction write bumps _pendingWrites and computes deadline after queue wait.
                let releaseBlocker;
                const blocker = session._enqueue(
                    () =>
                        new Promise((resolve) => {
                            releaseBlocker = resolve;
                        })
                );
                const writePromise = session.peripheralTransaction(
                    {
                        writes: [
                            {
                                address: 0x40020000,
                                size: 4,
                                expected: [0x78, 0x56, 0x34, 0x12],
                                bytes: [0x01, 0x02, 0x03, 0x04]
                            }
                        ]
                    },
                    500
                );
                assert.strictEqual(session._pendingWrites, 1, "queued peripheral write must increment _pendingWrites");
                // Advance clock past the 500 ms timeout BEFORE dequeueing — post-queue deadline must keep it alive!
                await clock.advance(600);
                releaseBlocker();
                await blocker;
                const res = await writePromise;
                assert.strictEqual(session._pendingWrites, 0);
                assert.deepStrictEqual(res.writes, [{ bytesWritten: 4, readBack: [0x01, 0x02, 0x03, 0x04] }]);
            } finally {
                await session.stop({ discardPending: true });
            }
        }
    );

    await scenario(
        "Win32SerialPort rescues missed EV_RXCHAR via ClearCommError(cbInQue), cancels pending wait in flushInput, and caps sync spins",
        async () => {
            const clock = new FakeClock(1000);
            let queued = Buffer.alloc(0);
            let pendingWait = null;
            let cancelCalls = 0;
            let syncWaitAlwaysReady = false;
            let readCalls = 0;
            const makeApi = () => {
                let lastErr = 997;
                let eventId = 200;
                const getOverlapped = (_h, ov, _count, _wait) => {
                    if (pendingWait && ov === pendingWait.ov) {
                        if (pendingWait.cancelled) {
                            pendingWait = null;
                            lastErr = 995;
                            return 0;
                        }
                        lastErr = 996; // ERROR_IO_INCOMPLETE
                        return 0;
                    }
                    return 1;
                };
                getOverlapped.async = (_h, ov, _count, _wait, cb) => {
                    if (pendingWait && ov === pendingWait.ov) {
                        pendingWait = null;
                    }
                    setImmediate(() => cb(null, 1));
                };
                return {
                    CreateFileW: () => 101,
                    CreateEventW: () => ++eventId,
                    ResetEvent: (ev) => {
                        if (pendingWait)
                            assert.notStrictEqual(ev, pendingWait.event, "must not reset active wait event");
                        return 1;
                    },
                    SetupComm: () => 1,
                    GetCommState: () => 1,
                    SetCommState: () => 1,
                    SetCommTimeouts: () => 1,
                    SetCommMask: () => 1,
                    PurgeComm: () => 1,
                    GetLastError: () => lastErr,
                    ClearCommError: (_h, _errBuf, comstat) => {
                        comstat.writeUInt32LE(queued.length, 4);
                        return 1;
                    },
                    ReadFile: (_h, buf, n, countBuf, ov) => {
                        readCalls++;
                        if (pendingWait)
                            assert.notStrictEqual(ov, pendingWait.ov, "ReadFile must use separate OVERLAPPED");
                        const take = Math.min(queued.length, n);
                        if (take > 0) {
                            queued.copy(buf, 0, 0, take);
                            queued = queued.subarray(take);
                        }
                        countBuf.writeUInt32LE(take, 0);
                        return 1;
                    },
                    WaitCommEvent: (_h, mask, ov) => {
                        if (syncWaitAlwaysReady) {
                            mask.writeUInt32LE(1, 0);
                            return 1;
                        }
                        pendingWait = { ov, event: ov.readBigUInt64LE ? null : null, cancelled: false };
                        lastErr = 997;
                        return 0;
                    },
                    WaitForSingleObject: {
                        async: (_ev, ms, cb) => {
                            clock.time += ms;
                            // Simulate a driver dropping EV_RXCHAR even though bytes arrived in RX queue.
                            setImmediate(() => cb(null, 258)); // WAIT_TIMEOUT
                        }
                    },
                    GetOverlappedResult: getOverlapped,
                    CancelIoEx: (_h, ov) => {
                        cancelCalls++;
                        if (pendingWait && (ov === null || ov === pendingWait.ov)) pendingWait.cancelled = true;
                        return 1;
                    },
                    CloseHandle: () => 1
                };
            };

            const port = new Win32SerialPort("COM17", 2000000, { api: makeApi(), clock });
            try {
                // 1) Idle tick arms WaitCommEvent; then tail bytes arrive without EV_RXCHAR firing.
                assert.strictEqual((await port.readSome(64)).length, 0);
                assert.ok(pendingWait, "WaitCommEvent armed across idle tick");

                queued = Buffer.from("TAIL_PACKET");
                const rescued = await port.readSome(64);
                assert.strictEqual(rescued.toString("ascii"), "TAIL_PACKET");
                assert.ok(pendingWait, "rescue ReadFile must not disturb pending WaitCommEvent OVERLAPPED");

                // 2) flushInput() cancels and reaps the armed wait instead of leaving _waitingRx stale.
                const cancelsBefore = cancelCalls;
                port.flushInput();
                assert.ok(cancelCalls > cancelsBefore, "flushInput explicitly cancels armed WaitCommEvent");
                assert.strictEqual(pendingWait, null, "sync reap cleared cancelled wait");
                assert.strictEqual(port._waitingRx, false);

                // 3) Synchronous empty-read WaitCommEvent spin is strictly bounded (<= MAX_SYNC_RX_SPINS).
                syncWaitAlwaysReady = true;
                readCalls = 0;
                const tBefore = clock.now();
                assert.strictEqual((await port.readSome(64)).length, 0);
                assert.ok(readCalls <= 6, `expected bounded sync spin reads, got ${readCalls}`);
                assert.strictEqual(clock.now(), tBefore, "bounded spin exits immediately without busy-waiting 20 ms");
            } finally {
                await port.close();
            }
        }
    );

    await scenario(
        "NearDapTransport re-sequences strictly safe STREAM_CTRL/DAP after timeout, reconciles STOP via STATS+SID, and protects writes/MMIO",
        async () => {
            const safeMemRead = Buffer.alloc(12);
            safeMemRead[0] = STREAM_SUBCMD_MEM_OP;
            safeMemRead[1] = STREAM_MEM_OP_READ;
            safeMemRead[2] = 4;
            safeMemRead.writeUInt32LE(0x20000000, 4);
            const periphMemRead = Buffer.from(safeMemRead);
            periphMemRead.writeUInt32LE(0x40010000, 4);
            const unalignedMemRead = Buffer.from(safeMemRead);
            unalignedMemRead.writeUInt32LE(0x20000002, 4);
            const memWrite = Buffer.from(safeMemRead);
            memWrite[1] = STREAM_MEM_OP_WRITE;

            assert.strictEqual(isIdempotentStreamCtrl(Buffer.from([STREAM_SUBCMD_STOP])), false);
            assert.strictEqual(isIdempotentStreamCtrl(Buffer.from([STREAM_SUBCMD_STATS])), true);
            assert.strictEqual(isIdempotentStreamCtrl(safeMemRead), true);
            assert.strictEqual(isIdempotentStreamCtrl(periphMemRead), false);
            assert.strictEqual(isIdempotentStreamCtrl(unalignedMemRead), false);
            assert.strictEqual(isIdempotentStreamCtrl(Buffer.from([STREAM_SUBCMD_MEM_OP, STREAM_MEM_OP_READ])), false);
            assert.strictEqual(isIdempotentStreamCtrl(memWrite), false);
            assert.strictEqual(isIdempotentStreamCtrl(Buffer.from([STREAM_SUBCMD_START])), false);
            assert.strictEqual(
                isIdempotentStreamCtrl(
                    Buffer.from([STREAM_SUBCMD_MEM_OP_BATCH, 1, 0, 0, STREAM_MEM_OP_READ, 4, 0, 0, 0, 0x20, 0, 0, 0, 0])
                ),
                true
            );
            assert.strictEqual(
                isIdempotentStreamCtrl(
                    Buffer.from([STREAM_SUBCMD_MEM_OP_BATCH, 1, 0, 0, STREAM_MEM_OP_READ, 4, 0, 0, 0, 0x40, 0, 0, 0, 0])
                ),
                false
            );
            assert.strictEqual(
                isIdempotentStreamCtrl(
                    Buffer.from([STREAM_SUBCMD_MEM_OP_BATCH, 1, 0, 0, 2, 4, 0, 0, 0, 0x20, 0, 0, 0, 0])
                ),
                false
            );
            assert.strictEqual(
                isIdempotentStreamCtrl(
                    Buffer.from([
                        STREAM_SUBCMD_MEM_OP_BATCH,
                        1,
                        0,
                        0,
                        STREAM_MEM_OP_WRITE,
                        4,
                        0,
                        0,
                        0,
                        0x20,
                        0,
                        0,
                        0,
                        0
                    ])
                ),
                false
            );
            assert.strictEqual(isIdempotentDapCmd(Buffer.from([0x00, 0x04])), true);
            assert.strictEqual(isIdempotentDapCmd(Buffer.from([0x11, 0x00, 0x12, 0x7a, 0x00])), true);
            assert.strictEqual(isIdempotentDapCmd(Buffer.from([0x02, 0x01])), false);
            assert.strictEqual(isIdempotentDapCmd(Buffer.from([0x03])), false);
            assert.strictEqual(isIdempotentDapCmd(Buffer.from([0x05, 0x00, 0x01])), false);

            const clock = new FakeClock(1000);
            const tick = setInterval(() => clock.advance(50), 2);
            const dev = new FakeNearDapDevice({ startInBinary: true, wireless: true });
            const basePort = dev.createPort();
            const streamCtrlSeqs = [];
            const dapTimeoutSeqs = [];
            let mode = "idle";
            let dropCount = 0;
            let orphanRunning = false;
            const wrappedPort = {
                ...basePort,
                async write(data) {
                    const p = new BinFrameParser();
                    p.push(data);
                    const frame = p.popFrame();
                    if (frame && frame.msgType === BIN_CMD_STREAM_CTRL_SLE) {
                        const sub = frame.payload[0];
                        streamCtrlSeqs.push({ sub, seq: frame.seq });
                        if (mode === "stop_reconcile_already_stopped" && sub === STREAM_SUBCMD_STOP) {
                            if (dropCount === 0) {
                                dropCount++;
                                return; // attempt 1 times out
                            }
                            if (dropCount === 1) {
                                dropCount++;
                                dev.enqueueRx(
                                    encodeBinFrame(frame.msgType, frame.seq, Buffer.alloc(0), BIN_STATUS_CRC_ERR)
                                );
                                return;
                            }
                        } else if (mode === "stop_reconcile_still_running" && sub === STREAM_SUBCMD_STOP) {
                            if (dropCount === 0) {
                                dropCount++;
                                return; // attempt 1 times out
                            }
                            if (dropCount === 1) {
                                dropCount++;
                                dev.enqueueRx(
                                    encodeBinFrame(frame.msgType, frame.seq, Buffer.alloc(0), BIN_STATUS_CRC_ERR)
                                );
                                return;
                            }
                            // bounded fresh-seq STOP after STATS passes through to basePort
                        } else if (mode === "stop_reconcile_foreign_sid" && sub === STREAM_SUBCMD_STOP) {
                            if (dropCount === 0) {
                                dropCount++;
                                return;
                            }
                            dev.enqueueRx(
                                encodeBinFrame(frame.msgType, frame.seq, Buffer.alloc(0), BIN_STATUS_CRC_ERR)
                            );
                            return;
                        } else if (mode === "stats_last_retry_crc" && sub === STREAM_SUBCMD_STATS) {
                            if (dropCount < 2) {
                                dropCount++;
                                return; // attempts 1 & 2 time out
                            }
                            if (dropCount === 2) {
                                dropCount++;
                                dev.enqueueRx(
                                    encodeBinFrame(frame.msgType, frame.seq, Buffer.alloc(0), BIN_STATUS_CRC_ERR)
                                );
                                return;
                            }
                        } else if (mode === "write_timeout_then_crc") {
                            if (dropCount === 0) {
                                dropCount++;
                                return; // timeout
                            }
                            dev.enqueueRx(
                                encodeBinFrame(frame.msgType, frame.seq, Buffer.alloc(0), BIN_STATUS_CRC_ERR)
                            );
                            return;
                        } else if (mode === "start_orphan" && sub === STREAM_SUBCMD_START) {
                            // Target actually started stream, but START reply dropped over the air.
                            orphanRunning = true;
                            dev.sessionId++;
                            dev.streamConfig = { flags: 0, rateHz: 200, swdClockHz: 8000000, keepaliveMs: 0, vars: [] };
                            return;
                        }
                    } else if (frame && frame.msgType === BIN_CMD_DAP_SLE && mode === "dap_timeout_then_crc") {
                        dapTimeoutSeqs.push(frame.seq);
                        if (dropCount === 0) {
                            dropCount++;
                            return; // timeout
                        }
                        if (dropCount === 1) {
                            dropCount++;
                            dev.enqueueRx(
                                encodeBinFrame(frame.msgType, frame.seq, Buffer.alloc(0), BIN_STATUS_CRC_ERR)
                            );
                            return;
                        }
                    }
                    return basePort.write(data);
                }
            };
            const transport = new NearDapTransport({
                port: "COM17",
                wireless: true,
                clock,
                portFactory: () => wrappedPort
            });
            try {
                await transport.open();

                // 1a) STOP timeout -> CRC_ERR -> STATS confirms target already stopped (no blind 2nd STOP)
                mode = "stop_reconcile_already_stopped";
                dropCount = 0;
                streamCtrlSeqs.length = 0;
                const stop1 = await transport.streamStop({ timeoutMs: 200, retries: 3 });
                assert.strictEqual(stop1.status, 0);
                assert.strictEqual(stop1.reconciledViaStats, true);
                assert.strictEqual(transport.streamActive, false);
                assert.deepStrictEqual(
                    streamCtrlSeqs.map((e) => e.sub),
                    [STREAM_SUBCMD_STOP, STREAM_SUBCMD_STOP, STREAM_SUBCMD_STATS]
                );
                assert.strictEqual(streamCtrlSeqs[0].seq, streamCtrlSeqs[1].seq, "first retry keeps seq for cache");

                // 1b) STOP timeout -> CRC_ERR -> STATS confirms same SID still running -> 1 bounded fresh-seq STOP
                mode = "idle";
                const started = await transport.streamStart([{ addr: 0x20000000, size: 4 }], 200);
                mode = "stop_reconcile_still_running";
                dropCount = 0;
                streamCtrlSeqs.length = 0;
                const stop2 = await transport.streamStop({ timeoutMs: 200, retries: 3 });
                assert.strictEqual(stop2.subcmd, STREAM_SUBCMD_STOP);
                assert.strictEqual(stop2.running, false);
                assert.strictEqual(stop2.sessionId, started.sessionId);
                assert.strictEqual(transport.streamActive, false);
                assert.deepStrictEqual(
                    streamCtrlSeqs.map((e) => e.sub),
                    [STREAM_SUBCMD_STOP, STREAM_SUBCMD_STOP, STREAM_SUBCMD_STATS, STREAM_SUBCMD_STOP]
                );
                assert.notStrictEqual(streamCtrlSeqs[3].seq, streamCtrlSeqs[1].seq);

                // 1c) STOP timeout -> STATS shows foreign SID running -> refuses blind STOP and keeps streamActive=true
                mode = "idle";
                await transport.streamStart([{ addr: 0x20000000, size: 4 }], 200);
                dev.sessionId += 5;
                mode = "stop_reconcile_foreign_sid";
                dropCount = 0;
                streamCtrlSeqs.length = 0;
                await assert.rejects(transport.streamStop({ timeoutMs: 200, retries: 3 }), { code: "NEARDAP_TIMEOUT" });
                assert.strictEqual(transport.streamActive, true, "must not silently clear active flag on foreign SID");
                assert.deepStrictEqual(
                    streamCtrlSeqs.map((e) => e.sub),
                    [STREAM_SUBCMD_STOP, STREAM_SUBCMD_STOP, STREAM_SUBCMD_STATS]
                );
                mode = "idle";
                dev.streamConfig = null;
                transport._streamActive = false;
                transport._activeStreamSid = null;

                // 2) Idempotent STATS landing CRC_ERR on final retry recovers via extra resyncBudget
                mode = "stats_last_retry_crc";
                dropCount = 0;
                streamCtrlSeqs.length = 0;
                const stRsp = await transport.streamTargetStats();
                assert.strictEqual(stRsp.status, 0);
                assert.strictEqual(streamCtrlSeqs.length, 4);
                assert.notStrictEqual(streamCtrlSeqs[3].seq, streamCtrlSeqs[2].seq);

                // 3) Non-idempotent inline WRITE never allocates a fresh seq after timeout
                mode = "write_timeout_then_crc";
                dropCount = 0;
                streamCtrlSeqs.length = 0;
                await assert.rejects(transport.streamMemWrite(0x20000000, 0x1234, { size: 4, timeoutMs: 200 }), {
                    code: "NEARDAP_TIMEOUT"
                });
                assert.strictEqual(new Set(streamCtrlSeqs.map((e) => e.seq)).size, 1, "writes must never change seq");

                // 4) streamStart timeout probes target stats and stops orphan stream cleanly
                mode = "start_orphan";
                dev.streamStopCount = 0;
                await assert.rejects(transport.streamStart([{ addr: 0x20000000, size: 4 }], 200), {
                    code: "NEARDAP_TIMEOUT"
                });
                assert.strictEqual(orphanRunning, true);
                assert.strictEqual(dev.streamStopCount, 1, "orphan stream stopped automatically after START timeout");
                assert.strictEqual(dev.streamConfig, null);

                // 5) Wireless idempotent DAP_Info (0x00) re-sequences after timeout + CRC_ERR, while DAP_Connect (0x02) does not
                mode = "dap_timeout_then_crc";
                dropCount = 0;
                dapTimeoutSeqs.length = 0;
                const dapRsp = await transport.dapExchange(Buffer.from([0x00, 0x04]));
                assert.strictEqual(dapRsp[0], 0x00);
                assert.strictEqual(dapTimeoutSeqs.length, 3);
                assert.strictEqual(dapTimeoutSeqs[0], dapTimeoutSeqs[1]);
                assert.notStrictEqual(dapTimeoutSeqs[2], dapTimeoutSeqs[1]);

                // 6) Upper-layer inline read retry: retries SRAM transient SWD glitch once, never retries peripheral MMIO
                const { createInlineStreamMemory } = require("../src/nearDapStreamOps");
                const readAttempts = [];
                const mockMemTransport = {
                    async streamMemRead(addr, opts) {
                        readAttempts.push(addr);
                        if (addr === 0x20000000 && readAttempts.filter((a) => a === addr).length === 1) {
                            throw Object.assign(new Error("transient NO_ACK"), { code: "NEARDAP_TARGET", ack: 7 });
                        }
                        if (addr === 0x40010000) {
                            throw Object.assign(new Error("transient NO_ACK"), { code: "NEARDAP_TARGET", ack: 7 });
                        }
                        return {
                            bytes: Buffer.alloc(opts.size, 0x5a),
                            value: 0x5a5a5a5a,
                            size: opts.size,
                            addr,
                            ack: 1
                        };
                    },
                    async streamMemWrite() {}
                };
                const memAdapter = createInlineStreamMemory(mockMemTransport, 0);
                const sramBytes = await memAdapter.readMemory(0x20000000, 4);
                assert.strictEqual(sramBytes.length, 4);
                assert.strictEqual(
                    readAttempts.filter((a) => a === 0x20000000).length,
                    2,
                    "SRAM transient read retried once"
                );
                await assert.rejects(memAdapter.readMemory(0x40010000, 4), { code: "NEARDAP_TARGET" });
                assert.strictEqual(
                    readAttempts.filter((a) => a === 0x40010000).length,
                    1,
                    "MMIO read must never retry"
                );
            } finally {
                mode = "idle";
                await transport.close();
                assert.strictEqual(transport.lastExitAck, true);
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "NearDapStreamWatchdog recovers stalled streams and cleanly disconnects across all four keepalive failure modes",
        async () => {
            // Case 1: Temporary SLE drop + reconnect recovers stream and emits neardap_stream_recovered gap.
            {
                const dev = new FakeNearDapDevice({
                    startInBinary: true,
                    wireless: true,
                    features: FW_FEAT_BIN_SELF_RECOVERY | FW_FEAT_STREAM_MEM_OP
                });
                const clock = new FakeClock(10000);
                const tick = setInterval(() => clock.advance(25), 2);
                const gaps = [];
                const disconnects = [];
                const session = new NearDapSamplingSession(
                    { port: "COM17", wireless: true, clock, portFactory: () => dev.createPort() },
                    { onSampleGap: (g) => gaps.push(g), onDisconnect: (e) => disconnects.push(e) }
                );
                try {
                    session.setSamplingPlan({
                        graphItems: [{ name: "v0", address: 0x20000000, size: 4 }],
                        graphIntervalMs: 5 // 200 Hz
                    });
                    session.setSamplingEnabled(true);
                    await session.start();
                    const initialSessionId = dev.sessionId;
                    dev.pushStreamBatch(4, 0, 1000000n);
                    await waitFor(() => (session._stream?.receivedBatches || 0) >= 1, 1000);

                    // Simulate transient SLE disconnect (host clears stream), then link returns after 500 ms.
                    dev.linkState = 2; // SCANNING
                    dev.streamConfig = null;
                    setTimeout(() => {
                        dev.linkState = 5; // READY
                    }, 30);

                    await waitFor(() => dev.sessionId > initialSessionId, 3000, "watchdog auto-recovered stream");
                    assert.ok(gaps.some((g) => g.reason === "neardap_stream_recovered"));
                    assert.strictEqual(disconnects.length, 0);
                    dev.pushStreamBatch(4, 0, 2000000n);
                    await waitFor(() => (session._stream?.receivedBatches || 0) >= 1, 1000);
                } finally {
                    await session.stop({ discardPending: true });
                    clearInterval(tick);
                }
            }

            // Case 2: All 4 permanent-stall keepalive outcomes exit 0 Hz hang cleanly within 10 s virtual clock.
            for (const mode of ["timeout", "exception", "hostReadyFalse", "alwaysReadyDeadStream"]) {
                const dev = new FakeNearDapDevice({
                    startInBinary: true,
                    wireless: true,
                    features: FW_FEAT_BIN_SELF_RECOVERY | FW_FEAT_STREAM_MEM_OP
                });
                const clock = new FakeClock(10000);
                const disconnects = [];
                const session = new NearDapSamplingSession(
                    { port: "COM17", wireless: true, clock, portFactory: () => dev.createPort() },
                    { onDisconnect: (e) => disconnects.push(e) }
                );
                try {
                    session.setSamplingPlan({
                        graphItems: [{ name: "v0", address: 0x20000000, size: 4 }],
                        graphIntervalMs: 5 // 200 Hz
                    });
                    session.setSamplingEnabled(true);
                    const startPromise = session.start();
                    const bootTick = setInterval(() => clock.advance(20), 2);
                    try {
                        await startPromise;
                    } finally {
                        clearInterval(bootTick);
                    }
                    dev.pushStreamBatch(4, 0, 1000000n);
                    await waitFor(() => (session._stream?.receivedBatches || 0) >= 1, 1000);

                    if (mode === "timeout") {
                        session.transport.queryStatus = async () => null;
                    } else if (mode === "exception") {
                        session.transport.queryStatus = async () => {
                            throw new Error("Simulated keepalive failure");
                        };
                    } else if (mode === "hostReadyFalse") {
                        session.transport.queryStatus = async () => ({
                            ...session.statusInfo,
                            linkReady: false,
                            linkState: "SCAN"
                        });
                    }
                    // Stop pushing batches and advance virtual clock 10 seconds in 250 ms steps.
                    for (let elapsed = 0; elapsed < 10000 && disconnects.length === 0; elapsed += 250) {
                        await clock.advance(250);
                        await new Promise((r) => setImmediate(r));
                    }
                    assert.strictEqual(disconnects.length, 1, `${mode}: must disconnect instead of hanging at 0 Hz`);
                    assert.strictEqual(session._stream, null, `${mode}: _stream must be cleared on stall disconnect`);
                    assert.ok(
                        ["NEARDAP_STREAM_STALLED", "NEARDAP_SLE_LINK"].includes(disconnects[0].code),
                        `${mode}: unexpected disconnect code ${disconnects[0].code}`
                    );
                } finally {
                    await session.stop({ discardPending: true }).catch(() => {});
                }
            }
        }
    );

    await scenario(
        "Hybrid host-poll uses zero-pause inline MEM_OP_BATCH for runtime structs and static overflow, with legacy PARAM_ERR fallback",
        async () => {
            const dev = new FakeNearDapDevice({
                startInBinary: true,
                wireless: true,
                maxStreamVars: 2,
                features: FW_FEAT_STREAM_MEM_OP | FW_FEAT_STREAM_MEM_BATCH | FW_FEAT_BIN_SELF_RECOVERY
            });
            // Hardware stream vars (2 slots) + 1 static overflow var + 1 pointer runtime struct (like _SEGGER_RTT)
            dev.writeWord(0x20000000, 111);
            dev.writeWord(0x20000004, 222);
            dev.writeWord(0x20000008, 0xdeadbeef); // static overflow
            dev.writeWord(0x20000100, 0x0000002a); // root.count = 42
            dev.writeWord(0x20000104, 0x20000200); // root.p -> Node
            dev.writeWord(0x20000200, 0x00000064); // node.x = 100
            dev.writeWord(0x20000204, 0x000000c8); // node.y = 200

            const runtimeLayout = {
                root: 3,
                types: [
                    { kind: "scalar", watchType: "u32", typeName: "uint32_t", byteSize: 4 },
                    {
                        kind: "class",
                        typeName: "Node",
                        byteSize: 8,
                        fields: [
                            { name: "x", offset: 0, type: 0 },
                            { name: "y", offset: 4, type: 0 }
                        ]
                    },
                    { kind: "pointer", typeName: "Node *", byteSize: 4, target: 1, pointerTarget: "data" },
                    {
                        kind: "class",
                        typeName: "RttLike",
                        byteSize: 8,
                        fields: [
                            { name: "count", offset: 0, type: 0 },
                            { name: "p", offset: 4, type: 2 }
                        ]
                    }
                ]
            };
            const ramRanges = [{ start: 0x20000000, end: 0x20001000 }];
            const clock = new FakeClock(1000);
            const tick = setInterval(() => clock.advance(10), 2);
            const trees = [];
            const overflowSeen = [];
            const gaps = [];
            const session = new NearDapSamplingSession(
                { port: "COM17", wireless: true, clock, portFactory: () => dev.createPort() },
                {
                    onSampleGap: (g) => gaps.push(g),
                    onSampleFrames: (frames) => {
                        for (const f of frames) {
                            for (const s of f.samples || []) {
                                if (s.name === "g_rtt" && s.runtimeTree) trees.push(s.runtimeTree);
                                if (s.name === "overflowVar" && s.bytes) overflowSeen.push(s.bytes.readUInt32LE(0));
                            }
                        }
                    }
                }
            );
            try {
                session.setSamplingPlan({
                    graphItems: [
                        { name: "s0", address: 0x20000000, size: 4 },
                        { name: "s1", address: 0x20000004, size: 4 },
                        { name: "overflowVar", address: 0x20000008, size: 4 }
                    ],
                    sidebarItems: [
                        {
                            name: "g_rtt",
                            address: 0x20000100,
                            size: 8,
                            runtimeLayout,
                            runtimeExpanded: ["", ".p", ".p.value"],
                            runtimeRanges: ramRanges,
                            runtimeWriteRanges: ramRanges
                        }
                    ],
                    graphIntervalMs: 5
                });
                session.setSamplingEnabled(true);
                await session.start();
                await waitFor(() => trees.length >= 1 && overflowSeen.length >= 1, 1500, "inline hybrid poll sample");
                await session.waitForIdle();

                assert.strictEqual(dev.streamStopCount, 0, "inline hybrid poll must never stop hardware stream");
                assert.ok(!gaps.some((g) => g.reason === "neardap_swd_bus_pause"), "zero swd_bus_pause gaps");
                assert.ok(dev.inlineBatchCalls.length >= 1, "executed via STREAM_SUBCMD_MEM_OP_BATCH");
                assert.strictEqual(overflowSeen.at(-1), 0xdeadbeef);
                const ptr = trees.at(-1).members.find((m) => m.name === "p");
                assert.strictEqual(ptr?.members?.[0]?.members?.find((m) => m.name === "x")?.value, 100);
                assert.strictEqual(ptr?.members?.[0]?.members?.find((m) => m.name === "y")?.value, 200);

                // Legacy rejection (PARAM_ERR) latches _inlineMemBatchSupported=false and falls back to _withSwdBus.
                dev.rejectBatchAsLegacy = true;
                const countBefore = trees.length;
                await waitFor(() => trees.length > countBefore, 2000, "fallback _withSwdBus hybrid poll");
                await session.waitForIdle();
                assert.strictEqual(session._inlineMemBatchSupported, false);
                assert.ok(dev.streamStopCount >= 1, "fallback stops stream to use SWD bus");
                assert.ok(gaps.some((g) => g.reason === "neardap_swd_bus_pause"));
            } finally {
                await session.stop({ discardPending: true });
                clearInterval(tick);
            }
        }
    );

    await scenario(
        "Linux cold open polls AT in short slices, parked open skips preamble sleep, and wired close parks at AT baud",
        async () => {
            const coldDevice = new FakeNearDapDevice({
                startInBinary: false,
                boardMode: BIN_MODE_SLE,
                dropFirstAtQueries: 2
            });
            const coldClock = new FakeClock(1000);
            const atQueryTimes = [];
            const coldTransport = new NearDapTransport({
                port: "/dev/ttyUSB1",
                wireless: true,
                clock: coldClock,
                portFactory: () => {
                    const port = coldDevice.createPort(coldClock);
                    const origWrite = port.write.bind(port);
                    port.write = async (data) => {
                        if (data.toString("ascii").includes("AT+E5STAT?")) {
                            atQueryTimes.push(coldClock.monotonicMs());
                        }
                        return origWrite(data);
                    };
                    return port;
                }
            });
            let coldSettled = false;
            const openCold = coldTransport.open().finally(() => {
                coldSettled = true;
            });
            try {
                for (let elapsed = 0; elapsed < 2000 && !coldSettled; elapsed += 10) {
                    await coldClock.advance(10);
                }
                assert.strictEqual(coldSettled, true, "cold Linux open should settle within virtual clock budget");
                await openCold;
                assert.strictEqual(atQueryTimes.length, 3);
                assert.ok(
                    atQueryTimes[1] - atQueryTimes[0] <= 200,
                    `slice 1 too slow: ${atQueryTimes[1] - atQueryTimes[0]}`
                );
                assert.ok(
                    atQueryTimes[2] - atQueryTimes[1] <= 200,
                    `slice 2 too slow: ${atQueryTimes[2] - atQueryTimes[1]}`
                );
            } finally {
                await coldTransport.close();
            }

            const wiredDevice = new FakeNearDapDevice({
                startInBinary: true,
                wireless: false,
                boardMode: BIN_MODE_WIRED
            });
            const wiredClock = new FakeClock(2000);
            const preambleWrites = [];
            let firstAtTime = null;
            const wiredFirst = new NearDapTransport({
                port: "/dev/ttyUSB1",
                wireless: false,
                clock: wiredClock,
                portFactory: () => wiredDevice.createPort(wiredClock)
            });
            const wiredSecond = new NearDapTransport({
                port: "/dev/ttyUSB1",
                wireless: false,
                clock: wiredClock,
                portFactory: () => {
                    throw new Error("should reuse parked wired handle");
                }
            });
            let parked = null;
            try {
                await wiredFirst.open();
                await wiredFirst.close({ park: (serial) => (parked = serial) });
                assert.ok(parked, "wired close should park AT handle after EXIT_BIN");
                assert.strictEqual(wiredDevice.binaryMode, false);
                assert.strictEqual(wiredDevice.closed, false);
                assert.strictEqual(parked.baudrate, 115200);

                const origWrite = parked.write.bind(parked);
                const startMs = wiredClock.monotonicMs();
                parked.write = async (data) => {
                    const text = data.toString("ascii");
                    if (firstAtTime === null) {
                        if (text.includes("AT+E5STAT?")) firstAtTime = wiredClock.monotonicMs();
                        else preambleWrites.push(text);
                    }
                    return origWrite(data);
                };
                let parkedSettled = false;
                const openParked = wiredSecond.open(parked).finally(() => {
                    parkedSettled = true;
                });
                for (let elapsed = 0; elapsed < 500 && !parkedSettled; elapsed += 10) {
                    await wiredClock.advance(10);
                }
                assert.strictEqual(parkedSettled, true, "parked wired open should settle within virtual clock budget");
                await openParked;
                assert.deepStrictEqual(preambleWrites, [], "parked open must skip CRLF preamble");
                assert.strictEqual(firstAtTime, startMs, "parked open must send AT+E5STAT? without sleeping");
            } finally {
                await wiredFirst.close();
                await wiredSecond.close();
            }
        }
    );

    console.log("Near-DAP session and transport tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
