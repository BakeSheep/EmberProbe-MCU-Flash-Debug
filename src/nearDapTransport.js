"use strict";

const crypto = require("crypto");
const { SYSTEM_CLOCK } = require("./samplingClock");
const { openSerialPort, normalizeSerialPortName } = require("./hardware/serialTransport");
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
    BIN_CMD_SET_PEER,
    BIN_CMD_STREAM_CTRL_SLE,
    BIN_CMD_STREAM_CTRL_WIRED,
    BIN_CMD_STREAM_DATA,
    BIN_CMD_STREAM_HOST_CTRL,
    BIN_CMD_TRANSFER_ABORT,
    BIN_HOST_CTRL_GET_STATS,
    BIN_HOST_CTRL_SET_FLASH_FREEZE,
    BIN_HOST_CTRL_SET_RATE_POLICY,
    BIN_HOST_CTRL_SET_SINK_ONLY,
    BIN_MODE_UNPAIR,
    BIN_SESSION_FLAG_SLE_RX_DMA,
    BIN_SESSION_FLAG_WIRED,
    BIN_SESSION_PROFILE_DEBUG_RTT,
    BIN_SESSION_PROFILE_DEFAULT,
    BIN_SESSION_PROFILE_FLASH,
    BIN_SESSION_PROFILE_STREAM,
    BIN_STATUS_BUSY,
    BIN_STATUS_CRC_ERR,
    BIN_STATUS_OK,
    BIN_STATUS_PARAM_ERR,
    BIN_STATUS_PAYLOAD_SIZE,
    BIN_STATUS_SLE_LINK,
    BIN_STATUS_UNKNOWN_CMD,
    BIN_STREAM_DEFAULT_BATCH_BYTES,
    BIN_STREAM_MAX_PAYLOAD,
    DAP_DEFAULT_PACKET_COUNT,
    DAP_PACKET_SIZE,
    DEFAULT_AT_BAUD,
    DEFAULT_HIGH_BAUD,
    DEFAULT_SLE_INTERVAL,
    FW_FEAT_SLE_RX_DMA,
    FW_FEAT_WIRED_SESSION_PAUSE,
    STREAM_FLAG_AUTO_ATTACH,
    STREAM_MEM_BATCH_ENTRY_SIZE,
    STREAM_MEM_BATCH_MAX_OPS,
    STREAM_MEM_BATCH_REQ_HDR_SIZE,
    STREAM_MEM_OP_READ,
    STREAM_MEM_OP_REQ_SIZE,
    STREAM_MEM_OP_WRITE,
    STREAM_STATUS_OK,
    STREAM_STATUS_SWD_FAIL,
    STREAM_SUBCMD_MEM_OP,
    STREAM_SUBCMD_MEM_OP_BATCH,
    STREAM_SUBCMD_STATS,
    STREAM_SUBCMD_STOP,
    BinFrameParser,
    dapCommandLength,
    encodeBinFrame,
    encodeStreamMemBatchReq,
    encodeStreamMemOpReq,
    encodeStreamStartReq,
    normalizeNearDapPeer,
    parseAtStatLine,
    parseBinScanResponse,
    parseBinStatus,
    parseStreamHostStats,
    parseStreamMemBatchRsp,
    parseStreamMemOpRsp,
    parseStreamStartRsp,
    parseStreamTargetStats
} = require("./nearDapProtocol");

const BIN_FLAG_NATIVE_DAP = 0x01;
const MIN_PROBE_STATUS_LEN = 29;
const BIN_OK_RE = /^\+E5BIN:OK,(\d+),(\d+)$/;
const IDEMPOTENT_DAP_CMDS = new Set([0x00, 0x01, 0x04, 0x11, 0x13]);
const SAFE_REREAD_MAX_ADDR = 0x40000000;

const SESSION_PROFILE_MAP = Object.freeze({
    default: BIN_SESSION_PROFILE_DEFAULT,
    flash: BIN_SESSION_PROFILE_FLASH,
    "debug-rtt": BIN_SESSION_PROFILE_DEBUG_RTT,
    debug_rtt: BIN_SESSION_PROFILE_DEBUG_RTT,
    stream: BIN_SESSION_PROFILE_STREAM
});

function resolveSessionProfile(profile) {
    if (typeof profile === "number" && Number.isInteger(profile) && profile >= 0 && profile <= 3) {
        return profile;
    }
    if (typeof profile === "string") {
        const key = profile.trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(SESSION_PROFILE_MAP, key)) {
            return SESSION_PROFILE_MAP[key];
        }
    }
    return BIN_SESSION_PROFILE_DEFAULT;
}

function defaultNearDapPortFactory(port, baudrate, opts) {
    return openSerialPort(port, baudrate, {
        ...opts,
        errorCode: "NEARDAP_IO",
        unsupportedCode: "NEARDAP_UNSUPPORTED_PLATFORM"
    });
}

function readUInt32LE(buf, offset) {
    return (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0;
}

/**
 * Returns true only for naturally aligned 1/2/4-byte accesses below the Cortex-M peripheral region
 * (Code/SRAM < 0x40000000), excluding read-to-clear peripheral registers and FIFOs.
 * @param {number} addr
 * @param {number} size
 */
function isSafeRereadAddr(addr, size) {
    if (size !== 1 && size !== 2 && size !== 4) return false;
    const u32 = addr >>> 0;
    if (u32 >= SAFE_REREAD_MAX_ADDR) return false;
    return (u32 & (size - 1)) === 0;
}

function nearDapError(code, message, extra = {}) {
    return Object.assign(new Error(message), { code, ...extra });
}

function makeKey(msgType, seq) {
    return ((msgType & 0xff) << 16) | (seq & 0xffff);
}

/**
 * Returns true when a STREAM_CTRL payload is strictly side-effect-free / safe to re-read so it can
 * safely allocate a fresh UART sequence number after a timeout or sequence desynchronization.
 * STREAM_START, STREAM_STOP (reconciled via STATS first), EXPECT, writes, peripheral addresses,
 * and unaligned/short payloads are never blindly re-sequenced.
 * @param {Buffer | Uint8Array} payload
 */
function isIdempotentStreamCtrl(payload) {
    if (!payload || payload.length < 1) return false;
    const sub = payload[0];
    if (sub === STREAM_SUBCMD_STATS) return true;
    if (sub === STREAM_SUBCMD_MEM_OP) {
        if (payload.length < STREAM_MEM_OP_REQ_SIZE || payload[1] !== STREAM_MEM_OP_READ) return false;
        return isSafeRereadAddr(readUInt32LE(payload, 4), payload[2]);
    }
    if (sub === STREAM_SUBCMD_MEM_OP_BATCH) {
        if (payload.length < STREAM_MEM_BATCH_REQ_HDR_SIZE) return false;
        const count = payload[1];
        const flags = payload[3];
        if (
            count < 1 ||
            count > STREAM_MEM_BATCH_MAX_OPS ||
            flags !== 0 ||
            payload.length < STREAM_MEM_BATCH_REQ_HDR_SIZE + count * STREAM_MEM_BATCH_ENTRY_SIZE
        ) {
            return false;
        }
        for (let i = 0; i < count; i++) {
            const off = STREAM_MEM_BATCH_REQ_HDR_SIZE + i * STREAM_MEM_BATCH_ENTRY_SIZE;
            if (payload[off] !== STREAM_MEM_OP_READ) return false;
            if (!isSafeRereadAddr(readUInt32LE(payload, off + 2), payload[off + 1])) return false;
        }
        return true;
    }
    return false;
}

/**
 * Returns true when a CMSIS-DAP packet is safe to re-sequence after a timeout-induced
 * in-flight expiry (configuration/info/connect commands only; never transfer/write commands).
 * @param {Buffer | Uint8Array} packet
 */
function isIdempotentDapCmd(packet) {
    return Boolean(packet && packet.length >= 1 && IDEMPOTENT_DAP_CMDS.has(packet[0]));
}

/**
 * Full-duplex Near-DAP binary UART transport supporting both SLE wireless and direct wired modes,
 * CMSIS-DAP pass-through, and WS63 onboard autonomous hardware-timer streaming.
 */
class NearDapTransport {
    /**
     * @param {{
     *   port: string,
     *   wireless?: boolean,
     *   peer?: string,
     *   peerSave?: boolean,
     *   unpair?: boolean,
     *   atBaudrate?: number,
     *   highBaudrate?: number,
     *   sleInterval?: number,
     *   forceSleInterval?: boolean,
     *   profile?: "default" | "flash" | "debug-rtt" | "stream" | number,
     *   linkWaitMs?: number,
     *   expectedLocalMac?: string,
     *   clock?: typeof SYSTEM_CLOCK,
     *   portFactory?: (port: string, baudrate: number, opts?: any) => any,
     *   onStreamData?: (seq: number, payload: Buffer, rxMs: number) => void,
     *   onFatalError?: (error: Error) => void
     * }} options
     */
    constructor(options) {
        this.expectedLocalMac = options.expectedLocalMac || "";
        this.portName = normalizeSerialPortName(options.port);
        if (!this.portName) throw nearDapError("NEARDAP_INVALID_ARG", "Near-DAP serial port is required");
        this.wireless = options.wireless !== false;
        this.peer = normalizeNearDapPeer(options.peer || "");
        this.peerSave = options.peerSave === true;
        this.unpairOnStart = options.unpair === true;
        this.atBaudrate = Number(options.atBaudrate) || DEFAULT_AT_BAUD;
        this.highBaudrate = Number(options.highBaudrate) || DEFAULT_HIGH_BAUD;
        this.sessionProfile = resolveSessionProfile(options.profile);
        this.forceSleInterval = options.forceSleInterval === true;
        this.targetSleInterval =
            options.sleInterval === undefined ? DEFAULT_SLE_INTERVAL : Math.max(0, Number(options.sleInterval) || 0);
        this.linkWaitMs = Number(options.linkWaitMs) > 0 ? Number(options.linkWaitMs) : 6000;
        this.clock = options.clock || SYSTEM_CLOCK;
        this.portFactory = options.portFactory || defaultNearDapPortFactory;
        this.onStreamData = options.onStreamData || null;
        this.onFatalError = options.onFatalError || null;

        this._serial = null;
        this._parser = new BinFrameParser({
            maxPayload: BIN_STREAM_MAX_PAYLOAD,
            onCrcFail: (msgType, seq) => this._notifyRxCorrupt(msgType, seq)
        });
        this._nextSeq = 1;
        this._pending = new Map();
        this._ctrlQueue = Promise.resolve();
        this._rxRunning = false;
        this._rxLoopPromise = null;
        this._binaryMode = false;
        this._streamActive = false;
        this._activeStreamSid = null;
        this._streamStopPendingVerify = false;
        this._closed = false;

        this.packetSize = DAP_PACKET_SIZE;
        this.packetCount = 1;
        this.serialNumber = "NEARDAP-0001";
        this.lastStatus = null;
        this.lastExitAck = null;
        this.lastExitStatus = null;
        this.lastStreamStopReconciled = false;
        this.streamRxFrames = 0;
        this.streamRxBytes = 0;
        this.streamCrcErrors = 0;
    }

    get isOpen() {
        return !!this._serial && !this._closed;
    }

    get binaryMode() {
        return this._binaryMode;
    }

    get streamActive() {
        return this._streamActive;
    }

    _nowMs() {
        return this.clock.monotonicMs?.() ?? this.clock.now();
    }

    _sleep(ms) {
        if (!(ms > 0)) return Promise.resolve();
        return new Promise((resolve) => this.clock.schedule(resolve, ms));
    }

    _allocSeq() {
        const seq = this._nextSeq;
        this._nextSeq = (this._nextSeq + 1) & 0xffff;
        if (this._nextSeq === 0) this._nextSeq = 1;
        return seq;
    }

    async open(idleSerial = null) {
        if (this._closed) throw nearDapError("NEARDAP_CLOSED", "Near-DAP transport is closed");
        if (this._serial) return this.lastStatus;
        this._serial = idleSerial || (await this.portFactory(this.portName, this.highBaudrate, { clock: this.clock }));
        try {
            return await this._setupSession(!!idleSerial);
        } catch (error) {
            await this.close().catch(() => {});
            throw error;
        }
    }

    _checkBoard(status) {
        if (this.expectedLocalMac && status.localMac !== this.expectedLocalMac)
            throw nearDapError("NEARDAP_BOARD_CHANGED", "Near-DAP serial board changed", {
                i18nKey: "neardap.boardChanged"
            });
    }

    async _setupSession(fromAt = false) {
        const isLinuxPort = this.portName.startsWith("/");
        // A retained port acknowledged EXIT_BIN. Run the full role/peer and fresh session handshake.
        let status = fromAt ? null : await this._probeBinaryInit(isLinuxPort ? 40 : 50, isLinuxPort ? 1 : 2);
        if (status) {
            this._checkBoard(status);
            this._applyStatusMeta(status);
            this._binaryMode = true;
        }

        if (!this._binaryMode) {
            await this._serial.setBaudrate(this.atBaudrate);
            if (!fromAt) {
                await this._serial.write(Buffer.from("\r\n", "ascii"));
                await this._sleep(20);
            }
            this._serial.flushInput();

            let atStatus = null;
            if (isLinuxPort && !fromAt) {
                // Opening a Linux CH340/CH341 tty briefly pulses DTR/RTS and resets WS63 (~370-850 ms boot).
                // Poll in short slices so AT+E5STAT? succeeds right after boot instead of stalling on a 600 ms timeout.
                const atDeadline = this._nowMs() + 1400;
                while (!atStatus && this._nowMs() < atDeadline && !this._closed) {
                    const remaining = atDeadline - this._nowMs();
                    atStatus = await this._queryStatAt(Math.min(150, Math.max(30, remaining)));
                }
            } else {
                atStatus = await this._queryStatAt(600);
                if (!atStatus && !this._closed) {
                    // Firmware with BIN_SELF_RECOVERY exits binary mode after UART framing errors at 115200 baud.
                    await this._sleep(80);
                    await this._serial.write(Buffer.from("\r\n", "ascii"));
                    await this._sleep(20);
                    this._serial.flushInput();
                    atStatus = await this._queryStatAt(600);
                }
            }
            if (atStatus) {
                this._checkBoard(atStatus);
                this.serialNumber = `NEARDAP-${atStatus.localMac}`;
            }

            status = await this._enterBinaryFromAt(this.highBaudrate);
            if (!status) {
                throw nearDapError(
                    "NEARDAP_BINARY_UNAVAILABLE",
                    `Failed to enter Near-DAP binary mode @ ${this.highBaudrate} baud on ${this.portName}`
                );
            }
            this._checkBoard(status);
            this._applyStatusMeta(status);
            this._binaryMode = true;
        }

        this._startRxLoop();

        let flags = 0;
        if (!this.wireless && status.features & FW_FEAT_WIRED_SESSION_PAUSE) {
            flags |= BIN_SESSION_FLAG_WIRED;
        }
        if (this.wireless) {
            if (status.boardMode !== "SLE") {
                throw nearDapError(
                    "NEARDAP_SLE_LINK",
                    `Near-DAP board is in ${status.boardMode} mode; switch it to SLE mode first`,
                    { i18nKey: "neardap.sleModeRequired" }
                );
            }
            if (status.baudrate === 2000000 && status.features & FW_FEAT_SLE_RX_DMA) {
                flags |= BIN_SESSION_FLAG_SLE_RX_DMA;
            }
        }
        await this._beginBinarySession(flags, this.sessionProfile);
        const refreshed = await this.queryStatus();
        if (refreshed) status = refreshed;
        if (this.wireless && status.boardMode !== "SLE") {
            throw nearDapError(
                "NEARDAP_SLE_LINK",
                `Near-DAP board is in ${status.boardMode} mode; switch it to SLE mode first`,
                { i18nKey: "neardap.sleModeRequired" }
            );
        }

        if (this.wireless) {
            if (this.unpairOnStart) {
                const cleared = await this.unpair();
                if (cleared.status) status = cleared.status;
            }
            if (this.peer) {
                if (this.peer !== "ANY" && status.localMac && this.peer === status.localMac) {
                    throw nearDapError(
                        "NEARDAP_PEER_INVALID",
                        `Near-DAP peer MAC cannot match local host MAC (${status.localMac})`,
                        { i18nKey: "err.NEARDAP_PEER_INVALID" }
                    );
                }
                const alreadyMatched =
                    !this.peerSave &&
                    (this.peer === "ANY"
                        ? !status.peerPinned
                        : status.peerPinned &&
                          status.pinnedMac === this.peer &&
                          status.linkState === "READY" &&
                          status.peerMac === this.peer);
                if (!alreadyMatched) {
                    const pinned = await this.setPeer(this.peer, this.peerSave);
                    if (pinned.status) status = pinned.status;
                }
            }
            const linkDeadline = this._nowMs() + this.linkWaitMs;
            while (status.linkState !== "READY" && this._nowMs() < linkDeadline && !this._closed) {
                await this._sleep(40);
                const res = await this._binCommandActive(BIN_CMD_PING, Buffer.alloc(0), 250);
                if (res && res.status === BIN_STATUS_OK && res.payload.length >= BIN_STATUS_PAYLOAD_SIZE) {
                    status = parseBinStatus(res.payload);
                    this._applyStatusMeta(status);
                }
            }
            const expectedPeer = this.peer === "ANY" ? "" : this.peer || status.pinnedMac;
            if (status.linkState !== "READY") {
                const peerInfo = expectedPeer ? `, expectedPeer=${expectedPeer}` : "";
                throw nearDapError(
                    "NEARDAP_SLE_LINK",
                    `Near-DAP SLE link is not ready (state=${status.linkState}, local=${status.localMac}${peerInfo})`,
                    { i18nKey: "neardap.sleLinkNotReady", retryable: true }
                );
            }
            if (expectedPeer && status.peerMac !== expectedPeer) {
                throw nearDapError(
                    "NEARDAP_PEER_MISMATCH",
                    `Near-DAP connected to unexpected peer ${status.peerMac || "UNKNOWN"} (expected ${expectedPeer})`,
                    {
                        i18nKey: "neardap.peerMismatch",
                        i18nParams: { expected: expectedPeer, actual: status.peerMac || "UNKNOWN" }
                    }
                );
            }
            const phyDeadline = this._nowMs() + 350;
            while (status.txPhy === "1M" && this._nowMs() < phyDeadline && !this._closed) {
                await this._sleep(25);
                const res = await this._binCommandActive(BIN_CMD_PING, Buffer.alloc(0), 200);
                if (res && res.status === BIN_STATUS_OK && res.payload.length >= BIN_STATUS_PAYLOAD_SIZE) {
                    status = parseBinStatus(res.payload);
                    this._applyStatusMeta(status);
                }
            }
            const shouldApplyHostInterval =
                this.forceSleInterval || this.sessionProfile === BIN_SESSION_PROFILE_DEFAULT;
            if (
                shouldApplyHostInterval &&
                status.pipelined &&
                this.targetSleInterval > 0 &&
                status.connInterval !== this.targetSleInterval &&
                !this._closed
            ) {
                const updated = await this.setConnInterval(this.targetSleInterval);
                if (updated.ok && updated.status) status = updated.status;
            }
        }

        this.lastStatus = status;
        return status;
    }

    async _beginBinarySession(flags, profile = BIN_SESSION_PROFILE_DEFAULT) {
        const nonce = crypto.randomBytes(8);
        const payload = Buffer.concat([nonce, Buffer.from([flags & 0xff, profile & 0xff])]);
        for (let attempt = 0; attempt < 3; attempt++) {
            const res = await this._binCommandActive(BIN_CMD_NEW_SESSION, payload, 500);
            if (res?.status === BIN_STATUS_OK && res.payload.equals(nonce)) return true;
            if (res?.status === BIN_STATUS_UNKNOWN_CMD || res?.status === BIN_STATUS_PARAM_ERR) {
                throw nearDapError(
                    "NEARDAP_FIRMWARE_UPGRADE_REQUIRED",
                    "Near-DAP firmware rejected Protocol v3 NEW_SESSION; upgrade firmware to v0.4.0+",
                    { i18nKey: "err.NEARDAP_FIRMWARE_UPGRADE_REQUIRED" }
                );
            }
            if (res?.status === BIN_STATUS_BUSY && attempt < 2) {
                await this._sleep(50);
                continue;
            }
            if (!res) continue;
            throw nearDapError(
                "NEARDAP_STATUS",
                `Near-DAP NEW_SESSION failed (status=0x${res.status.toString(16).toUpperCase()})`
            );
        }
        throw nearDapError("NEARDAP_TIMEOUT", "Near-DAP did not acknowledge the new binary session");
    }

    _applyStatusMeta(status) {
        this.lastStatus = status;
        if (status.packetSize >= 64 && status.packetSize <= 1024) this.packetSize = status.packetSize;
        this.packetCount = status.pipelined ? DAP_DEFAULT_PACKET_COUNT : 1;
        if (status.localMac) this.serialNumber = `NEARDAP-${status.localMac}`;
    }

    async _probeBinaryInit(timeoutMs = 120, attempts = 2) {
        this._parser.clear();
        this._serial.flushInput();
        for (let attempt = 0; attempt < attempts; attempt++) {
            const res = await this._binCommandSyncInit(BIN_CMD_PING, Buffer.alloc(0), timeoutMs);
            if (res && res.status === BIN_STATUS_OK && res.payload.length >= MIN_PROBE_STATUS_LEN) {
                return parseBinStatus(res.payload);
            }
        }
        return null;
    }

    async _binCommandSyncInit(msgType, payload, timeoutMs) {
        const seq = this._allocSeq();
        const frame = encodeBinFrame(msgType, seq, payload, 0, Math.max(DAP_PACKET_SIZE, this.packetSize));
        await this._serial.write(frame);
        const deadline = this._nowMs() + timeoutMs;
        while (!this._closed) {
            const parsed = this._parser.popFrame();
            if (parsed) {
                if (parsed.msgType === msgType && parsed.seq === seq) {
                    return { status: parsed.flags, payload: parsed.payload };
                }
                continue;
            }
            if (this._nowMs() >= deadline) return null;
            const chunk = await this._serial.readSome(2048);
            if (chunk.length) this._parser.push(chunk);
            else await this._sleep(2);
        }
        return null;
    }

    async _queryStatAt(timeoutMs = 600) {
        await this._serial.write(Buffer.from("AT+E5STAT?\r\n", "ascii"));
        const deadline = this._nowMs() + timeoutMs;
        while (this._nowMs() < deadline && !this._closed) {
            const line = await this._serial.readLine(Math.min(200, Math.max(30, deadline - this._nowMs())));
            if (line === null) continue;
            const parsed = parseAtStatLine(line);
            if (parsed) return parsed;
            if (line === "ERROR") return null;
        }
        return null;
    }

    async _enterBinaryFromAt(targetBaud) {
        await this._serial.write(Buffer.from(`AT+E5BIN=${targetBaud}\r\n`, "ascii"));
        const deadline = this._nowMs() + 800;
        let acceptedBaud = null;
        while (this._nowMs() < deadline && !this._closed) {
            const line = await this._serial.readLine(Math.min(150, Math.max(30, deadline - this._nowMs())));
            if (line === null) continue;
            const match = BIN_OK_RE.exec(line);
            if (match) {
                acceptedBaud = Number(match[1]);
                break;
            }
            if (line === "ERROR") return null;
        }
        if (!acceptedBaud) return null;

        await this._sleep(35);
        await this._serial.setBaudrate(acceptedBaud);
        this._parser.clear();

        const pingDeadline = this._nowMs() + 800;
        while (this._nowMs() < pingDeadline && !this._closed) {
            const res = await this._binCommandSyncInit(BIN_CMD_PING, Buffer.alloc(0), 120);
            if (res && res.status === BIN_STATUS_OK && res.payload.length >= MIN_PROBE_STATUS_LEN) {
                return parseBinStatus(res.payload);
            }
            await this._sleep(20);
        }
        return null;
    }

    _startRxLoop() {
        if (this._rxRunning) return;
        this._rxRunning = true;
        this._rxLoopPromise = this._rxLoop().catch((error) => {
            if (!this._closed) {
                this._failAllPending(error);
                this.onFatalError?.(error);
            }
        });
    }

    _notifyRxCorrupt(msgType, seq) {
        if (msgType === BIN_CMD_STREAM_DATA) {
            this.streamCrcErrors++;
            return;
        }
        const waiter = this._pending.get(makeKey(msgType, seq));
        if (waiter) waiter.deliver(BIN_STATUS_CRC_ERR, Buffer.alloc(0));
    }

    _failAllPending(error) {
        for (const waiter of this._pending.values()) waiter.fail(error);
        this._pending.clear();
    }

    async _rxLoop() {
        let idleTicks = 0;
        let consecutiveErrors = 0;
        let syncYieldCounter = 0;
        while (this._rxRunning && !this._closed && this._serial) {
            let chunk;
            try {
                chunk = await this._serial.readSome(32768);
                consecutiveErrors = 0;
            } catch (error) {
                if (!this._rxRunning || this._closed) break;
                consecutiveErrors++;
                if (consecutiveErrors >= 5) {
                    throw nearDapError("NEARDAP_IO", error.message || "Near-DAP serial connection lost", {
                        cause: error
                    });
                }
                await this._sleep(5);
                continue;
            }
            if (!this._rxRunning || this._closed) break;
            if (!chunk.length) {
                if (this._parser.bufferedBytes > 0) {
                    idleTicks++;
                    if (idleTicks >= 2) {
                        const header = this._parser.peekIncompleteHeader();
                        if (header) this._notifyRxCorrupt(header.msgType, header.seq);
                        this._parser.clear();
                        idleTicks = 0;
                    }
                }
                continue;
            }
            idleTicks = 0;
            this._parser.push(chunk);
            while (this._rxRunning && !this._closed) {
                const frame = this._parser.popFrame();
                if (!frame) break;
                if (frame.msgType === BIN_CMD_STREAM_DATA) {
                    this.streamRxFrames++;
                    this.streamRxBytes += frame.payload.length;
                    this.onStreamData?.(frame.seq, frame.payload, this._nowMs());
                    continue;
                }
                const key = makeKey(frame.msgType, frame.seq);
                const waiter = this._pending.get(key);
                if (waiter) waiter.deliver(frame.flags, frame.payload);
            }
            if (++syncYieldCounter >= 16) {
                syncYieldCounter = 0;
                await new Promise((resolve) => setImmediate(resolve));
            }
        }
    }

    async _binCommandActive(msgType, payload = Buffer.alloc(0), timeoutMs = 1000, explicitSeq = null) {
        if (!this._serial || this._closed) throw nearDapError("NEARDAP_CLOSED", "Near-DAP transport is closed");
        const seq = explicitSeq === null ? this._allocSeq() : explicitSeq & 0xffff;
        const key = makeKey(msgType, seq);
        const flags = msgType === BIN_CMD_DAP_WIRED || msgType === BIN_CMD_DAP_SLE ? BIN_FLAG_NATIVE_DAP : 0;
        const frame = encodeBinFrame(msgType, seq, payload, flags, Math.max(DAP_PACKET_SIZE, this.packetSize));

        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = this.clock.schedule(() => {
                if (settled) return;
                settled = true;
                this._pending.delete(key);
                resolve(null);
            }, timeoutMs);
            const waiter = {
                deliver: (status, rspPayload) => {
                    if (settled) return;
                    settled = true;
                    this.clock.cancel(timer);
                    this._pending.delete(key);
                    resolve({ status, payload: rspPayload });
                },
                fail: (error) => {
                    if (settled) return;
                    settled = true;
                    this.clock.cancel(timer);
                    this._pending.delete(key);
                    reject(error);
                }
            };
            this._pending.set(key, waiter);
            this._serial.write(frame).catch((error) => waiter.fail(error));
        });
    }

    /**
     * @template T
     * @param {() => Promise<T>} task
     * @returns {Promise<T>}
     */
    _enqueueCtrl(task) {
        const next = this._ctrlQueue.then(task, task);
        this._ctrlQueue = next.then(
            () => undefined,
            () => undefined
        );
        return next;
    }

    async queryStatus() {
        return this._enqueueCtrl(async () => {
            if (!this._binaryMode || this._closed) return null;
            const res = await this._binCommandActive(BIN_CMD_PING, Buffer.alloc(0), 400);
            if (res && res.status === BIN_STATUS_OK && res.payload.length >= BIN_STATUS_PAYLOAD_SIZE) {
                const status = parseBinStatus(res.payload);
                this._applyStatusMeta(status);
                return status;
            }
            return null;
        });
    }

    async setConnInterval(slots) {
        if (!this._binaryMode || this._closed) return { ok: false, status: null };
        const payload = Buffer.alloc(2);
        payload.writeUInt16LE(slots & 0xffff, 0);
        const res = await this._binCommandActive(BIN_CMD_SET_INTV, payload, 1000);
        if (!res) return { ok: false, status: null };
        const status = res.payload.length >= BIN_STATUS_PAYLOAD_SIZE ? parseBinStatus(res.payload) : null;
        if (status) this._applyStatusMeta(status);
        return { ok: res.status === BIN_STATUS_OK, status };
    }

    /**
     * Explicitly pins the Near-DAP dongle to a target SLE MAC address or clears pinning ("ANY").
     * @param {string} peer
     * @param {boolean} [persist]
     */
    async setPeer(peer, persist = false) {
        if (!this._binaryMode || this._closed) {
            throw nearDapError("NEARDAP_CLOSED", "Near-DAP transport is not in active binary mode");
        }
        const normalized = normalizeNearDapPeer(peer);
        if (!normalized) return { ok: true, status: this.lastStatus };
        if (normalized !== "ANY" && this.lastStatus?.localMac && normalized === this.lastStatus.localMac) {
            throw nearDapError(
                "NEARDAP_PEER_INVALID",
                `Near-DAP peer MAC cannot match local host MAC (${this.lastStatus.localMac})`,
                { i18nKey: "err.NEARDAP_PEER_INVALID" }
            );
        }
        const payload =
            normalized === "ANY"
                ? Buffer.from([0, persist ? 1 : 0])
                : Buffer.concat([Buffer.from([1, persist ? 1 : 0]), Buffer.from(normalized, "hex")]);
        const res = await this._binCommandActive(BIN_CMD_SET_PEER, payload, 1500);
        if (!res) throw nearDapError("NEARDAP_TIMEOUT", "Near-DAP SET_PEER command timed out");
        if (res.status === BIN_STATUS_PARAM_ERR) {
            throw nearDapError("NEARDAP_PEER_INVALID", `Near-DAP rejected peer MAC ${normalized}`, {
                i18nKey: "err.NEARDAP_PEER_INVALID"
            });
        }
        if (res.status !== BIN_STATUS_OK) {
            throw nearDapError(
                "NEARDAP_STATUS",
                `Near-DAP SET_PEER failed (status=0x${res.status.toString(16).toUpperCase()})`
            );
        }
        const status = res.payload.length >= BIN_STATUS_PAYLOAD_SIZE ? parseBinStatus(res.payload) : null;
        if (status) this._applyStatusMeta(status);
        return { ok: true, status };
    }

    /**
     * Clears stored SLE bonding/pairing entries on the Near-DAP dongle.
     */
    async unpair() {
        if (!this._binaryMode || this._closed) {
            throw nearDapError("NEARDAP_CLOSED", "Near-DAP transport is not in active binary mode");
        }
        const res = await this._binCommandActive(BIN_CMD_SET_MODE, Buffer.from([BIN_MODE_UNPAIR]), 1500);
        if (!res) throw nearDapError("NEARDAP_TIMEOUT", "Near-DAP UNPAIR command timed out");
        if (res.status !== BIN_STATUS_OK) {
            throw nearDapError(
                "NEARDAP_STATUS",
                `Near-DAP UNPAIR failed (status=0x${res.status.toString(16).toUpperCase()})`
            );
        }
        const status = res.payload.length >= BIN_STATUS_PAYLOAD_SIZE ? parseBinStatus(res.payload) : null;
        if (status) this._applyStatusMeta(status);
        return { ok: true, status };
    }

    /**
     * Queries cached or actively scanned nearby SLE targets via BIN_CMD_SCAN (0x0E).
     * @param {{ active?: boolean, durationMs?: number }} [options]
     */
    async scanTargets(options = {}) {
        if (!this._binaryMode || this._closed) {
            throw nearDapError("NEARDAP_CLOSED", "Near-DAP transport is not in active binary mode");
        }
        const active = options.active !== false;
        let payload;
        let timeoutMs = 1000;
        if (active) {
            const durationMs = Math.max(200, Math.min(3000, Math.round(Number(options.durationMs ?? 1200))));
            payload = Buffer.alloc(3);
            payload[0] = 1;
            payload.writeUInt16LE(durationMs, 1);
            timeoutMs = durationMs + 1500;
        } else {
            payload = Buffer.from([0]);
        }
        const res = await this._binCommandActive(BIN_CMD_SCAN, payload, timeoutMs);
        if (!res) throw nearDapError("NEARDAP_TIMEOUT", "Near-DAP SCAN command timed out");
        if (res.status === BIN_STATUS_UNKNOWN_CMD) {
            throw nearDapError("NEARDAP_SCAN_UNSUPPORTED", "Near-DAP firmware does not support BIN_CMD_SCAN", {
                i18nKey: "neardap.scanUnsupported"
            });
        }
        if (res.status !== BIN_STATUS_OK) {
            throw nearDapError(
                "NEARDAP_STATUS",
                `Near-DAP SCAN failed (status=0x${res.status.toString(16).toUpperCase()})`
            );
        }
        return parseBinScanResponse(res.payload);
    }

    /**
     * Flashes the onboard LED for physical board identification via BIN_CMD_IDENTIFY (0x0F).
     * @param {number} [durationMs]
     */
    async identify(durationMs = 3000) {
        if (!this._binaryMode || this._closed) {
            throw nearDapError("NEARDAP_CLOSED", "Near-DAP transport is not in active binary mode");
        }
        const dur = Math.max(0, Math.min(10000, Math.round(Number(durationMs))));
        const payload = Buffer.alloc(2);
        payload.writeUInt16LE(dur, 0);
        const res = await this._binCommandActive(BIN_CMD_IDENTIFY, payload, 1000);
        if (!res) throw nearDapError("NEARDAP_TIMEOUT", "Near-DAP IDENTIFY command timed out");
        if (res.status === BIN_STATUS_UNKNOWN_CMD) {
            throw nearDapError("NEARDAP_UNSUPPORTED_FIRMWARE", "Near-DAP firmware does not support LED identify", {
                i18nKey: "neardap.identifyUnsupported"
            });
        }
        if (res.status !== BIN_STATUS_OK) {
            throw nearDapError(
                "NEARDAP_STATUS",
                `Near-DAP IDENTIFY failed (status=0x${res.status.toString(16).toUpperCase()})`
            );
        }
        return { ok: true, durationMs: dur };
    }

    /**
     * Cleanly retires the active session and reboots the board via BIN_CMD_REBOOT (0x10).
     */
    async reboot() {
        if (!this._binaryMode || this._closed) {
            throw nearDapError("NEARDAP_CLOSED", "Near-DAP transport is not in active binary mode");
        }
        const res = await this._binCommandActive(BIN_CMD_REBOOT, Buffer.alloc(0), 1000);
        if (!res) throw nearDapError("NEARDAP_TIMEOUT", "Near-DAP REBOOT command timed out");
        if (res.status === BIN_STATUS_UNKNOWN_CMD) {
            throw nearDapError("NEARDAP_UNSUPPORTED_FIRMWARE", "Near-DAP firmware does not support binary reboot");
        }
        if (res.status !== BIN_STATUS_OK) {
            throw nearDapError(
                "NEARDAP_STATUS",
                `Near-DAP REBOOT failed (status=0x${res.status.toString(16).toUpperCase()})`
            );
        }
        this._streamActive = false;
        this._binaryMode = false;
        return { ok: true };
    }

    async _streamCtrlExchange(payload, timeoutMs = 1500, retries = 3) {
        return this._enqueueCtrl(async () => {
            if (!this._binaryMode) {
                throw nearDapError("NEARDAP_PROTOCOL", "Autonomous streaming requires high-speed binary UART mode");
            }
            const cmd = this.wireless ? BIN_CMD_STREAM_CTRL_SLE : BIN_CMD_STREAM_CTRL_WIRED;
            const idempotent = isIdempotentStreamCtrl(payload);
            let seq = this._allocSeq();
            let lastStatus = null;
            let sawTimeout = false;
            let crcErrors = 0;
            let resyncBudget = this.wireless && idempotent ? 1 : 0;
            let totalAttempts = retries;
            for (let attempt = 0; attempt < totalAttempts; attempt++) {
                const res = await this._binCommandActive(cmd, payload, timeoutMs, seq);
                if (!res) {
                    sawTimeout = true;
                    continue;
                }
                lastStatus = res.status;
                if (res.status === BIN_STATUS_OK && res.payload.length > 0) return res.payload;
                if (res.status === BIN_STATUS_CRC_ERR) {
                    crcErrors++;
                    if (this.wireless && idempotent && (sawTimeout || crcErrors >= 2)) {
                        // On initial seq desync (two CRC NACKs without a prior timeout), send a quick
                        // PING to advance idle expected_seq on both legacy and updated Host firmware.
                        if (!sawTimeout && crcErrors >= 2) {
                            await this._binCommandActive(BIN_CMD_PING, Buffer.alloc(0), 250).catch(() => null);
                        }
                        seq = this._allocSeq();
                        sawTimeout = false;
                        if (attempt + 1 >= totalAttempts && resyncBudget > 0) {
                            resyncBudget--;
                            totalAttempts++;
                        }
                    } else if (sawTimeout && payload[0] === STREAM_SUBCMD_STOP) {
                        // Host expired the original STOP seq; exit early so streamStop reconciles via STATS + SID.
                        break;
                    }
                    await this._sleep(5);
                    continue;
                }
                if (res.status === BIN_STATUS_SLE_LINK) {
                    throw nearDapError("NEARDAP_SLE_LINK", "Near-DAP SLE link is not ready for autonomous streaming", {
                        i18nKey: "neardap.sleLinkNotReady"
                    });
                }
                throw nearDapError(
                    "NEARDAP_STATUS",
                    `Stream control command failed with status 0x${res.status.toString(16).toUpperCase()}`
                );
            }
            throw nearDapError(
                "NEARDAP_TIMEOUT",
                `Near-DAP stream control command timed out (lastStatus=${lastStatus})`
            );
        });
    }

    async streamHostCtrl(op = BIN_HOST_CTRL_GET_STATS, sinkOnly = false, extra = null) {
        return this._enqueueCtrl(async () => {
            if (!this._binaryMode) {
                throw nearDapError("NEARDAP_PROTOCOL", "Host stream control requires binary UART mode");
            }
            let payload;
            if (op === BIN_HOST_CTRL_SET_SINK_ONLY) {
                payload = Buffer.from([op & 0xff, sinkOnly ? 1 : 0]);
            } else if (op === BIN_HOST_CTRL_SET_RATE_POLICY) {
                const mode = extra?.mode === "fixed" || extra?.mode === 1 ? 1 : 0;
                const tier = Math.max(0, Math.min(3, Number(extra?.tier) || 0));
                payload = Buffer.from([op & 0xff, mode, tier]);
            } else if (op === BIN_HOST_CTRL_SET_FLASH_FREEZE) {
                payload = Buffer.from([op & 0xff, extra?.frozen ? 1 : 0]);
            } else {
                payload = Buffer.from([op & 0xff]);
            }
            for (let attempt = 0; attempt < 3; attempt++) {
                const res = await this._binCommandActive(BIN_CMD_STREAM_HOST_CTRL, payload, 1000);
                if (!res) continue;
                if (res.status === BIN_STATUS_OK) return parseStreamHostStats(res.payload);
                if (res.status === BIN_STATUS_CRC_ERR) {
                    await this._sleep(5);
                    continue;
                }
                throw nearDapError(
                    "NEARDAP_STATUS",
                    `Host stream control failed (status=0x${res.status.toString(16)})`
                );
            }
            throw nearDapError("NEARDAP_TIMEOUT", "Host stream control timed out");
        });
    }

    async setSleRatePolicy(mode = "auto", tier = 0) {
        if (!this._binaryMode || !this.wireless) return false;
        try {
            await this.streamHostCtrl(BIN_HOST_CTRL_SET_RATE_POLICY, false, { mode, tier });
            return true;
        } catch {
            return false;
        }
    }

    async setSleFlashFreeze(frozen) {
        if (!this._binaryMode || !this.wireless) return false;
        try {
            await this.streamHostCtrl(BIN_HOST_CTRL_SET_FLASH_FREEZE, false, { frozen: Boolean(frozen) });
            return true;
        } catch {
            return false;
        }
    }

    async streamStart(variables, sampleRateHz, options = {}) {
        const req = encodeStreamStartReq(variables, sampleRateHz, {
            swdClockHz: options.swdClockHz ?? 8000000,
            flags: options.flags ?? STREAM_FLAG_AUTO_ATTACH,
            maxBatchBytes: options.maxBatchBytes ?? BIN_STREAM_DEFAULT_BATCH_BYTES,
            maxFlushMs: options.maxFlushMs ?? 20,
            apIndex: options.apIndex ?? 0,
            cswBase: options.cswBase ?? 0,
            keepaliveMs: options.keepaliveMs ?? 0
        });
        if (options.resetCounters !== false) {
            this.streamRxFrames = 0;
            this.streamRxBytes = 0;
            this.streamCrcErrors = 0;
        }
        let parsed = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            let rsp;
            try {
                rsp = await this._streamCtrlExchange(req, 2000);
            } catch (error) {
                if (error?.code === "NEARDAP_TIMEOUT" && !this._closed && this._binaryMode) {
                    // Best-effort reconcile: if START reached Target but its reply was lost over the air,
                    // stop the orphan stream so subsequent retries or callers do not hit STREAM_STATUS_BUSY.
                    const stats = await this.streamTargetStats().catch(() => null);
                    if (stats?.running) {
                        await this.streamStop({ timeoutMs: 1000, retries: 1 }).catch(() => {});
                    } else if (stats && !stats.running) {
                        this._streamActive = false;
                        this._activeStreamSid = null;
                    }
                }
                throw error;
            }
            parsed = parseStreamStartRsp(rsp);
            if (parsed.status === STREAM_STATUS_OK) break;
            if (parsed.status === 3 && attempt === 0) {
                await this._sleep(50);
                continue;
            }
            throw nearDapError(
                parsed.status === 2 ? "NEARDAP_TARGET" : "NEARDAP_STATUS",
                `Near-DAP target rejected stream start (status=${parsed.status})`,
                { status: parsed.status }
            );
        }
        this._streamActive = true;
        this._activeStreamSid = parsed.sessionId || null;
        this._streamStopPendingVerify = false;
        return parsed;
    }

    _applyStreamStopResult(parsed, expectedSid) {
        const sidOk = expectedSid == null || (parsed.sessionId > 0 && parsed.sessionId === expectedSid);
        if (parsed.subcmd === STREAM_SUBCMD_STOP && parsed.status === STREAM_STATUS_OK && !parsed.running && sidOk) {
            this._streamActive = false;
            this._activeStreamSid = null;
            this._streamStopPendingVerify = false;
            return true;
        }
        return false;
    }

    async streamStop(options = {}) {
        const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 2000;
        const retries = Number.isInteger(options.retries) && options.retries > 0 ? options.retries : 3;
        const expectedSid = this._activeStreamSid;
        this.lastStreamStopReconciled = false;
        try {
            const rsp = await this._streamCtrlExchange(Buffer.from([STREAM_SUBCMD_STOP]), timeoutMs, retries);
            const parsed = parseStreamTargetStats(rsp);
            this._applyStreamStopResult(parsed, expectedSid);
            return parsed;
        } catch (error) {
            if (error?.code === "NEARDAP_TIMEOUT" && !this._closed && this._binaryMode) {
                this._streamStopPendingVerify = true;
                const stats = await this.streamTargetStats().catch(() => null);
                if (stats && stats.status === STREAM_STATUS_OK) {
                    if (!stats.running) {
                        if (expectedSid == null || stats.sessionId === 0 || stats.sessionId === expectedSid) {
                            this._streamActive = false;
                            this._activeStreamSid = null;
                            this._streamStopPendingVerify = false;
                            this.lastStreamStopReconciled = true;
                            return { ...stats, reconciledViaStats: true };
                        }
                    } else if (expectedSid == null || stats.sessionId === expectedSid) {
                        const retryRsp = await this._streamCtrlExchange(
                            Buffer.from([STREAM_SUBCMD_STOP]),
                            timeoutMs,
                            1
                        );
                        const retryParsed = parseStreamTargetStats(retryRsp);
                        this._applyStreamStopResult(retryParsed, expectedSid);
                        return retryParsed;
                    }
                }
            }
            throw error;
        }
    }

    async streamTargetStats() {
        const rsp = await this._streamCtrlExchange(Buffer.from([STREAM_SUBCMD_STATS]), 1500);
        return parseStreamTargetStats(rsp);
    }

    /**
     * Executes an inline SWD memory read between stream sampling ticks without stopping the stream.
     * @param {number} addr
     * @param {{ size?: number, apIndex?: number, timeoutMs?: number }} [options]
     */
    async streamMemRead(addr, options = {}) {
        const size = options.size ?? 4;
        const req = encodeStreamMemOpReq({
            op: STREAM_MEM_OP_READ,
            size,
            addr,
            value: 0,
            apIndex: options.apIndex ?? 0
        });
        const rsp = await this._streamCtrlExchange(req, options.timeoutMs ?? 1500);
        const parsed = parseStreamMemOpRsp(rsp);
        if (parsed.status !== STREAM_STATUS_OK) {
            throw nearDapError(
                parsed.status === STREAM_STATUS_SWD_FAIL ? "NEARDAP_TARGET" : "NEARDAP_STATUS",
                `Near-DAP inline stream read failed (status=${parsed.status}, ack=${parsed.ack})`,
                { streamStatus: parsed.status, ack: parsed.ack }
            );
        }
        const bytes = Buffer.alloc(size);
        if (size === 4) bytes.writeUInt32LE(parsed.value >>> 0, 0);
        else if (size === 2) bytes.writeUInt16LE(parsed.value & 0xffff, 0);
        else bytes[0] = parsed.value & 0xff;
        return { bytes, value: parsed.value >>> 0, size, addr: parsed.addr, ack: parsed.ack };
    }

    /**
     * Executes an inline SWD memory write between stream sampling ticks without stopping the stream.
     * @param {number} addr
     * @param {number | Buffer} valueOrBytes
     * @param {{ size?: number, apIndex?: number, timeoutMs?: number }} [options]
     */
    async streamMemWrite(addr, valueOrBytes, options = {}) {
        const isBuf = Buffer.isBuffer(valueOrBytes);
        const size = options.size ?? (isBuf ? valueOrBytes.length : 4);
        let value = 0;
        if (isBuf) {
            if (size === 4) value = valueOrBytes.readUInt32LE(0);
            else if (size === 2) value = valueOrBytes.readUInt16LE(0);
            else if (size === 1) value = valueOrBytes[0];
        } else {
            value = Number(valueOrBytes) >>> 0;
        }
        const req = encodeStreamMemOpReq({
            op: STREAM_MEM_OP_WRITE,
            size,
            addr,
            value,
            apIndex: options.apIndex ?? 0
        });
        const rsp = await this._streamCtrlExchange(req, options.timeoutMs ?? 1500);
        const parsed = parseStreamMemOpRsp(rsp);
        if (parsed.status !== STREAM_STATUS_OK) {
            throw nearDapError(
                parsed.status === STREAM_STATUS_SWD_FAIL ? "NEARDAP_TARGET" : "NEARDAP_STATUS",
                `Near-DAP inline stream write failed (status=${parsed.status}, ack=${parsed.ack})`,
                { streamStatus: parsed.status, ack: parsed.ack }
            );
        }
        return { value: parsed.value >>> 0, size, addr: parsed.addr, ack: parsed.ack };
    }

    /**
     * Executes an inline STREAM_SUBCMD_MEM_OP_BATCH (0x05) sequence in a single inter-sample gap.
     * Never retries a batch containing a write on timeout.
     * @param {Array<{ op: number, size: number, addr: number, value?: number }>} ops
     * @param {{ apIndex?: number, timeoutMs?: number, retries?: number }} [options]
     */
    async streamMemBatch(ops, options = {}) {
        const req = encodeStreamMemBatchReq(ops, { apIndex: options.apIndex ?? 0 });
        const hasWrite = ops.some((entry) => entry?.op === STREAM_MEM_OP_WRITE);
        const retries = Number.isInteger(options.retries) && options.retries > 0 ? options.retries : hasWrite ? 1 : 3;
        const rsp = await this._streamCtrlExchange(req, options.timeoutMs ?? 2000, retries);
        return parseStreamMemBatchRsp(rsp);
    }

    async transferAbort() {
        if (!this._serial || this._closed || !this._binaryMode) return;
        const route = this.wireless ? BIN_CMD_DAP_SLE : BIN_CMD_DAP_WIRED;
        const frame = encodeBinFrame(BIN_CMD_TRANSFER_ABORT, 0, Buffer.from([route]), 0);
        await this._serial.write(frame).catch(() => {});
    }

    /**
     * Sends a single CMSIS-DAP command packet over the binary UART bridge (SLE or wired) with idempotent seq retry.
     * @param {Buffer | Uint8Array} request
     */
    async dapExchange(request) {
        const raw = Buffer.isBuffer(request) ? request : Buffer.from(request);
        const len = dapCommandLength(raw, this.packetSize);
        if (!len || len > this.packetSize) return Buffer.from([0xff]);
        const trimmed = Buffer.from(raw.subarray(0, len));
        if (trimmed.length === 1 && trimmed[0] === 0x07) {
            await this.transferAbort();
            return Buffer.from([0x07]);
        }
        const cmd = this.wireless ? BIN_CMD_DAP_SLE : BIN_CMD_DAP_WIRED;
        const slowCmd = trimmed[0] === 0x05 || trimmed[0] === 0x06 || trimmed[0] === 0x09 || trimmed[0] === 0x7f;
        const timeouts = this.wireless
            ? slowCmd
                ? [1000, 1500, 2000]
                : [600, 900, 1500]
            : slowCmd
              ? [600, 1000, 1500]
              : [250, 500, 800];
        const idempotent = this.wireless && isIdempotentDapCmd(trimmed);
        let seq = this._allocSeq();
        let crcRetries = 0;
        let sawTimeout = false;
        let resyncBudget = idempotent ? 2 : 0;

        for (let attempt = 0; attempt < timeouts.length; attempt++) {
            const res = await this._binCommandActive(cmd, trimmed, timeouts[attempt], seq);
            if (res) {
                if (res.status === BIN_STATUS_OK && res.payload.length > 0) return res.payload;
                if (res.status === BIN_STATUS_SLE_LINK) {
                    throw nearDapError("NEARDAP_SLE_LINK", "Near-DAP SLE link unavailable during CMSIS-DAP exchange");
                }
                if (res.status === BIN_STATUS_CRC_ERR && crcRetries < 8) {
                    crcRetries++;
                    if (sawTimeout && resyncBudget > 0) {
                        seq = this._allocSeq();
                        resyncBudget--;
                        sawTimeout = false;
                    }
                    attempt--;
                    if (crcRetries > 2) await this._sleep(2);
                    continue;
                }
                throw nearDapError(
                    "NEARDAP_STATUS",
                    `Near-DAP command 0x${trimmed[0].toString(16)} failed (0x${res.status.toString(16)})`
                );
            }
            sawTimeout = true;
            if (attempt + 1 < timeouts.length) await this._sleep(20);
        }
        throw nearDapError("NEARDAP_TIMEOUT", `Near-DAP CMSIS-DAP command 0x${trimmed[0].toString(16)} timed out`);
    }

    async close(options = {}) {
        if (this._closed) return;
        const serial = this._serial;
        if (serial && this._binaryMode) {
            if (this._streamActive && options.skipStreamStop !== true) {
                await this.streamStop({ timeoutMs: 800, retries: 1 }).catch(() => {});
            }
            this._streamActive = false;
            this._activeStreamSid = null;
            this.lastExitAck = false;
            this.lastExitStatus = null;
            const exitRes = await this._binCommandActive(BIN_CMD_EXIT_BIN, Buffer.alloc(0), 700).catch(() => null);
            if (exitRes) {
                this.lastExitStatus = exitRes.status;
                this.lastExitAck = exitRes.status === BIN_STATUS_OK;
            }
            this._binaryMode = false;
        }
        this._closed = true;
        this._rxRunning = false;
        this._failAllPending(nearDapError("NEARDAP_CLOSED", "Near-DAP transport closed"));
        if (serial) {
            serial.cancelIo?.();
            await this._rxLoopPromise?.catch(() => {});
            this._rxLoopPromise = null;
            this._serial = null;
            if (this.lastExitAck && options.park) {
                try {
                    // Also reap any cancelled Win32 wait before exposing a synchronously closable handle.
                    await serial.setBaudrate(this.atBaudrate);
                    if (options.park(serial)) return;
                } catch {
                    // A failed handoff must never keep the port locked.
                }
            }
            await serial.close().catch(() => {});
        }
    }
}

module.exports = { NearDapTransport, nearDapError, isSafeRereadAddr, isIdempotentStreamCtrl, isIdempotentDapCmd };
