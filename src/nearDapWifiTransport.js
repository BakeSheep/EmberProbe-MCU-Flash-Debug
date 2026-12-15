"use strict";

const net = require("net");
const { SYSTEM_CLOCK } = require("./samplingClock");
const { nearDapError } = require("./nearDapTransport");
const {
    BIN_STREAM_DEFAULT_BATCH_BYTES,
    BIN_STREAM_MAX_PAYLOAD,
    DAP_PACKET_SIZE,
    DEFAULT_WIFI_PORT,
    FW_FEAT_ATOMIC_CMD,
    FW_FEAT_STREAM_MEM_BATCH,
    FW_FEAT_STREAM_MEM_OP,
    FW_FEAT_TIMESTAMP,
    STREAM_FLAG_AUTO_ATTACH,
    STREAM_MEM_OP_READ,
    STREAM_MEM_OP_WRITE,
    STREAM_STATUS_OK,
    STREAM_STATUS_SWD_FAIL,
    STREAM_SUBCMD_MEM_OP,
    STREAM_SUBCMD_MEM_OP_BATCH,
    STREAM_SUBCMD_START,
    STREAM_SUBCMD_STATS,
    STREAM_SUBCMD_STOP,
    TCP_REQ_TYPE,
    TCP_RSP_TYPE,
    TCP_STREAM_CTRL_REQ_TYPE,
    TCP_STREAM_CTRL_RSP_TYPE,
    TCP_STREAM_DATA_TYPE,
    TcpDapFrameParser,
    dapCommandLength,
    encodeStreamMemBatchReq,
    encodeStreamMemOpReq,
    encodeStreamStartReq,
    encodeTcpDapPacket,
    parseNearDapWifiHost,
    parseStreamMemBatchRsp,
    parseStreamMemOpRsp,
    parseStreamStartRsp,
    parseStreamTargetStats
} = require("./nearDapProtocol");

const NEARDAP_SERIAL_RE = /^NEARDAP-([0-9A-F]{12})$/i;

/**
 * Resolves Wi-Fi endpoint host and port from flexible session/transport options.
 * @param {{ wifiHost?: string, host?: string, wifiPort?: number, port?: number }} options
 */
function resolveWifiEndpoint(options) {
    const rawHost = String(options.wifiHost || options.host || "").trim();
    const parsed = parseNearDapWifiHost(rawHost);
    if (!parsed) {
        throw nearDapError("NEARDAP_WIFI_HOST_INVALID", "Near-DAP Wi-Fi host is required", {
            i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
        });
    }
    const stripped = rawHost.replace(/^tcp:\/\//i, "");
    const explicitPort = Number(options.wifiPort ?? options.port);
    const hasPortInHost = !net.isIPv6(stripped) && /:\d+$/.test(stripped);
    const port =
        !hasPortInHost && Number.isInteger(explicitPort) && explicitPort >= 1 && explicitPort <= 65535
            ? explicitPort
            : parsed.port || DEFAULT_WIFI_PORT;
    const host = parsed.host;
    const endpoint = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
    return { host, port, endpoint };
}

/**
 * Full-duplex Near-DAP Wi-Fi TCP transport speaking the WS63 port-4441 "DAP\0" framed protocol
 * for CMSIS-DAP pass-through (types 1/2), stream control (types 3/4), and unsolicited stream batches (type 5).
 */
class NearDapWifiTransport {
    /**
     * @param {{
     *   wifiHost?: string,
     *   host?: string,
     *   wifiPort?: number,
     *   port?: number,
     *   connectTimeoutMs?: number,
     *   ioTimeoutMs?: number,
     *   clock?: typeof SYSTEM_CLOCK,
     *   socketFactory?: (opts: { host: string, port: number }) => any,
     *   onStreamData?: (seq: number, payload: Buffer, rxMs: number) => void,
     *   onFatalError?: (error: Error) => void
     * }} options
     */
    constructor(options = {}) {
        const resolved = resolveWifiEndpoint(options);
        this.host = resolved.host;
        this.port = resolved.port;
        this.endpoint = resolved.endpoint;
        this.wireless = false;
        this.isWifi = true;
        this.connectTimeoutMs = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : 5000;
        this.ioTimeoutMs = Number(options.ioTimeoutMs) > 0 ? Number(options.ioTimeoutMs) : 2500;
        this.clock = options.clock || SYSTEM_CLOCK;
        this.socketFactory = options.socketFactory || ((opts) => net.createConnection(opts));
        this.onStreamData = options.onStreamData || null;
        this.onFatalError = options.onFatalError || null;

        this._socket = null;
        this._parser = new TcpDapFrameParser({ maxPayload: BIN_STREAM_MAX_PAYLOAD });
        this._rpcTail = Promise.resolve();
        this._inflight = null;
        this._streamActive = false;
        this._closing = false;
        this._closed = false;
        this._fatalNotified = false;

        this.packetSize = DAP_PACKET_SIZE;
        this.packetCount = 1;
        this.serialNumber = `NEARDAP-WIFI-${this.host}`;
        this.targetMac = "";
        this.dapCapabilities = 0;
        this.features = 0;
        this.lastStatus = null;
        this.streamRxFrames = 0;
        this.streamRxBytes = 0;
        this.streamCrcErrors = 0;
    }

    get isOpen() {
        return !!this._socket && !this._closed && !this._closing;
    }

    get binaryMode() {
        return false;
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

    _buildStatus() {
        return {
            protoVer: 2,
            flags: 0x80,
            sleEnabled: false,
            connected: this.isOpen,
            hostReady: this.isOpen,
            peerPinned: false,
            advertising: false,
            scanning: false,
            pipelined: false,
            streamSupported: true,
            packetSize: this.packetSize,
            baudrate: 0,
            savedMode: "WIFI",
            activeRole: "WIFI",
            linkState: this.isOpen ? "READY" : "IDLE",
            txPhy: "WIFI",
            mcs: 0,
            connInterval: 0,
            connIntervalMs: 0,
            mtuSize: BIN_STREAM_MAX_PAYLOAD,
            localMac: "",
            peerMac: this.targetMac,
            pinnedMac: "",
            fwVersion: "",
            gitSha: "",
            maxStreamVars: 0,
            swdOwner: this.isOpen ? "WIFI" : "NONE",
            sleRssi: null,
            features: this.features,
            wifiState: this.isOpen ? "READY" : "OFF",
            wifiRssi: null,
            wifiHost: this.host,
            wifiPort: this.port
        };
    }

    async open() {
        if (this._closed) throw nearDapError("NEARDAP_CLOSED", "Near-DAP Wi-Fi transport is closed");
        if (this._socket) return this.lastStatus || this._buildStatus();

        const socket = await this._connectSocket();
        this._socket = socket;
        this._attachSocketListeners(socket);

        try {
            await this._probeDapInfo();
            this.lastStatus = this._buildStatus();
            return this.lastStatus;
        } catch (error) {
            await this.close().catch(() => {});
            throw error;
        }
    }

    _connectSocket() {
        return new Promise((resolve, reject) => {
            let settled = false;
            let socket;
            try {
                socket = this.socketFactory({ host: this.host, port: this.port });
            } catch (error) {
                reject(
                    nearDapError("NEARDAP_WIFI_CONNECT", `Failed to connect to Near-DAP Wi-Fi at ${this.endpoint}`, {
                        cause: error,
                        i18nKey: "neardap.wifiConnectFailed",
                        i18nParams: { endpoint: this.endpoint }
                    })
                );
                return;
            }
            const cleanup = () => {
                this.clock.cancel(timer);
                socket.off?.("connect", onConnect);
                socket.off?.("error", onError);
                socket.off?.("close", onClose);
            };
            const fail = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                try {
                    socket.destroy?.();
                } catch {}
                reject(error);
            };
            const onConnect = () => {
                if (settled) return;
                settled = true;
                cleanup();
                try {
                    socket.setNoDelay?.(true);
                    socket.setKeepAlive?.(true, 10000);
                } catch {}
                resolve(socket);
            };
            const onError = (error) => {
                fail(
                    nearDapError(
                        "NEARDAP_WIFI_CONNECT",
                        `Failed to connect to Near-DAP Wi-Fi at ${this.endpoint}: ${error?.message || error}`,
                        {
                            cause: error,
                            i18nKey: "neardap.wifiConnectFailed",
                            i18nParams: { endpoint: this.endpoint }
                        }
                    )
                );
            };
            const onClose = () => {
                fail(
                    nearDapError("NEARDAP_WIFI_CONNECT", `Near-DAP Wi-Fi closed connection to ${this.endpoint}`, {
                        i18nKey: "neardap.wifiConnectFailed",
                        i18nParams: { endpoint: this.endpoint }
                    })
                );
            };
            const timer = this.clock.schedule(() => {
                fail(
                    nearDapError("NEARDAP_WIFI_CONNECT", `Timed out connecting to Near-DAP Wi-Fi at ${this.endpoint}`, {
                        i18nKey: "neardap.wifiConnectFailed",
                        i18nParams: { endpoint: this.endpoint }
                    })
                );
            }, this.connectTimeoutMs);

            socket.once("connect", onConnect);
            socket.once("error", onError);
            socket.once("close", onClose);
        });
    }

    _attachSocketListeners(socket) {
        socket.on("data", (chunk) => this._onSocketData(chunk));
        socket.on("error", (error) => {
            if (this._closing || this._closed) return;
            this._handleFatal(
                nearDapError("NEARDAP_IO", `Near-DAP Wi-Fi socket error (${this.endpoint}): ${error.message}`, {
                    cause: error
                })
            );
        });
        socket.on("close", () => {
            if (this._closing || this._closed) return;
            this._handleFatal(nearDapError("NEARDAP_IO", `Near-DAP Wi-Fi connection closed (${this.endpoint})`));
        });
    }

    _onSocketData(chunk) {
        if (this._closed || !chunk?.length) return;
        this._parser.push(chunk);
        try {
            let frame;
            while ((frame = this._parser.popFrame()) !== null) {
                if (frame.type === TCP_STREAM_DATA_TYPE) {
                    this.streamRxFrames++;
                    this.streamRxBytes += frame.payload.length;
                    this.onStreamData?.(frame.flags, frame.payload, this._nowMs());
                    continue;
                }
                if (this._inflight && frame.type === this._inflight.expectedType) {
                    const waiter = this._inflight;
                    if (
                        waiter.expectedSubcmd !== null &&
                        waiter.expectedSubcmd !== undefined &&
                        (!frame.payload.length || frame.payload[0] !== waiter.expectedSubcmd)
                    ) {
                        throw nearDapError(
                            "NEARDAP_PROTOCOL",
                            `Near-DAP Wi-Fi stream control subcommand mismatch (expected=0x${waiter.expectedSubcmd.toString(16)}, got=0x${(frame.payload[0] ?? 0xff).toString(16)})`
                        );
                    }
                    this._inflight = null;
                    waiter.deliver(frame.payload);
                }
            }
        } catch (error) {
            this._handleFatal(error);
        }
    }

    _retireSocket() {
        const socket = this._socket;
        this._socket = null;
        if (socket) {
            try {
                socket.removeAllListeners?.();
                socket.destroy?.();
            } catch {}
        }
        this._parser.clear();
    }

    _handleFatal(error) {
        this._streamActive = false;
        const shouldNotify = !this._fatalNotified && !this._closing && !this._closed;
        this._closing = true;
        this._closed = true;
        this._retireSocket();
        const waiter = this._inflight;
        this._inflight = null;
        if (waiter) waiter.fail(error);
        this.lastStatus = this._buildStatus();
        if (shouldNotify) {
            this._fatalNotified = true;
            this.onFatalError?.(error);
        }
    }

    async _probeDapInfo() {
        const pktSizeRsp = await this.dapExchange(Buffer.from([0x00, 0xff]));
        if (pktSizeRsp && pktSizeRsp.length >= 4 && pktSizeRsp[0] === 0x00 && pktSizeRsp[1] === 2) {
            const sz = pktSizeRsp.readUInt16LE(2);
            if (sz >= 64 && sz <= BIN_STREAM_MAX_PAYLOAD) this.packetSize = sz;
        }
        try {
            const serRsp = await this.dapExchange(Buffer.from([0x00, 0x03]));
            if (serRsp && serRsp.length >= 2 && serRsp[0] === 0x00 && serRsp[1] > 0) {
                const len = Math.min(serRsp[1], serRsp.length - 2);
                const text = serRsp
                    .subarray(2, 2 + len)
                    .toString("ascii")
                    .replace(/\0+$/, "")
                    .trim();
                if (text) {
                    this.serialNumber = text;
                    const match = NEARDAP_SERIAL_RE.exec(text);
                    if (match) this.targetMac = match[1].toUpperCase();
                }
            }
        } catch {
            // Optional metadata; ignore if firmware omits serial number.
        }
        try {
            const capRsp = await this.dapExchange(Buffer.from([0x00, 0xf0]));
            if (capRsp && capRsp.length >= 3 && capRsp[0] === 0x00 && capRsp[1] >= 1) {
                this.dapCapabilities = capRsp[2];
                let feat = 0;
                if ((this.dapCapabilities & 0x10) !== 0) feat |= FW_FEAT_ATOMIC_CMD;
                if ((this.dapCapabilities & 0x20) !== 0) feat |= FW_FEAT_TIMESTAMP;
                // v0.2+ Near-DAP firmware advertises both ATOMIC_COMMANDS (0x10) and TEST_DOMAIN_TIMER (0x20).
                // Probe 0x05 batch support optimistically on v0.2+ Wi-Fi; older firmware replies 2-byte PARAM_ERR cleanly.
                if ((this.dapCapabilities & 0x30) === 0x30) feat |= FW_FEAT_STREAM_MEM_OP | FW_FEAT_STREAM_MEM_BATCH;
                this.features = feat;
            }
        } catch {
            // Optional capability probe; keep features=0 on legacy firmware.
        }
    }

    _exchange(reqType, expectedRspType, payload, timeoutMs = this.ioTimeoutMs, expectedSubcmd = null) {
        const run = () => this._exchangeLocked(reqType, expectedRspType, payload, timeoutMs, expectedSubcmd);
        const result = this._rpcTail.then(run, run);
        this._rpcTail = result.then(
            () => {},
            () => {}
        );
        return result;
    }

    _exchangeLocked(reqType, expectedRspType, payload, timeoutMs, expectedSubcmd = null) {
        if (!this.isOpen) {
            return Promise.reject(nearDapError("NEARDAP_CLOSED", "Near-DAP Wi-Fi transport is closed"));
        }
        const frame = encodeTcpDapPacket(payload, reqType, 0);
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = this.clock.schedule(() => {
                if (settled) return;
                this._handleFatal(
                    nearDapError("NEARDAP_TIMEOUT", `Near-DAP Wi-Fi request timed out (${this.endpoint})`)
                );
            }, timeoutMs);
            const waiter = {
                expectedType: expectedRspType,
                expectedSubcmd,
                deliver: (rspPayload) => {
                    if (settled) return;
                    settled = true;
                    this.clock.cancel(timer);
                    resolve(rspPayload);
                },
                fail: (error) => {
                    if (settled) return;
                    settled = true;
                    this.clock.cancel(timer);
                    reject(error);
                }
            };
            this._inflight = waiter;
            try {
                this._socket.write(frame, (err) => {
                    if (err) {
                        if (this._inflight === waiter) {
                            this._handleFatal(
                                nearDapError("NEARDAP_IO", `Near-DAP Wi-Fi write failed: ${err.message}`)
                            );
                        }
                    }
                });
            } catch (error) {
                if (this._inflight === waiter) {
                    this._handleFatal(nearDapError("NEARDAP_IO", `Near-DAP Wi-Fi write failed: ${error.message}`));
                }
            }
        });
    }

    async queryStatus() {
        this.lastStatus = this._buildStatus();
        return this.lastStatus;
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
            const rsp = await this._exchange(
                TCP_STREAM_CTRL_REQ_TYPE,
                TCP_STREAM_CTRL_RSP_TYPE,
                req,
                2500,
                STREAM_SUBCMD_START
            );
            parsed = parseStreamStartRsp(rsp);
            if (parsed.status === STREAM_STATUS_OK) break;
            if (parsed.status === 3 && attempt === 0) {
                await this._sleep(50);
                continue;
            }
            throw nearDapError(
                parsed.status === 2 ? "NEARDAP_TARGET" : "NEARDAP_STATUS",
                `Near-DAP Wi-Fi target rejected stream start (status=${parsed.status})`,
                { status: parsed.status }
            );
        }
        this._streamActive = true;
        this.lastStatus = this._buildStatus();
        return parsed;
    }

    async streamStop(options = {}) {
        const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 2000;
        try {
            const rsp = await this._exchange(
                TCP_STREAM_CTRL_REQ_TYPE,
                TCP_STREAM_CTRL_RSP_TYPE,
                Buffer.from([STREAM_SUBCMD_STOP]),
                timeoutMs,
                STREAM_SUBCMD_STOP
            );
            return parseStreamTargetStats(rsp);
        } finally {
            this._streamActive = false;
            this.lastStatus = this._buildStatus();
        }
    }

    async streamTargetStats() {
        const rsp = await this._exchange(
            TCP_STREAM_CTRL_REQ_TYPE,
            TCP_STREAM_CTRL_RSP_TYPE,
            Buffer.from([STREAM_SUBCMD_STATS]),
            1500,
            STREAM_SUBCMD_STATS
        );
        return parseStreamTargetStats(rsp);
    }

    /**
     * Executes an inline SWD memory read between stream ticks over Wi-Fi TCP.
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
        const rsp = await this._exchange(
            TCP_STREAM_CTRL_REQ_TYPE,
            TCP_STREAM_CTRL_RSP_TYPE,
            req,
            options.timeoutMs ?? 1500,
            STREAM_SUBCMD_MEM_OP
        );
        const parsed = parseStreamMemOpRsp(rsp);
        if (parsed.status !== STREAM_STATUS_OK) {
            throw nearDapError(
                parsed.status === STREAM_STATUS_SWD_FAIL ? "NEARDAP_TARGET" : "NEARDAP_STATUS",
                `Near-DAP Wi-Fi inline stream read failed (status=${parsed.status}, ack=${parsed.ack})`,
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
     * Executes an inline SWD memory write between stream ticks over Wi-Fi TCP.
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
        const rsp = await this._exchange(
            TCP_STREAM_CTRL_REQ_TYPE,
            TCP_STREAM_CTRL_RSP_TYPE,
            req,
            options.timeoutMs ?? 1500,
            STREAM_SUBCMD_MEM_OP
        );
        const parsed = parseStreamMemOpRsp(rsp);
        if (parsed.status !== STREAM_STATUS_OK) {
            throw nearDapError(
                parsed.status === STREAM_STATUS_SWD_FAIL ? "NEARDAP_TARGET" : "NEARDAP_STATUS",
                `Near-DAP Wi-Fi inline stream write failed (status=${parsed.status}, ack=${parsed.ack})`,
                { streamStatus: parsed.status, ack: parsed.ack }
            );
        }
        return { value: parsed.value >>> 0, size, addr: parsed.addr, ack: parsed.ack };
    }

    /**
     * Executes an inline STREAM_SUBCMD_MEM_OP_BATCH (0x05) sequence over Wi-Fi TCP.
     * @param {Array<{ op: number, size: number, addr: number, value?: number }>} ops
     * @param {{ apIndex?: number, timeoutMs?: number }} [options]
     */
    async streamMemBatch(ops, options = {}) {
        const req = encodeStreamMemBatchReq(ops, { apIndex: options.apIndex ?? 0 });
        const rsp = await this._exchange(
            TCP_STREAM_CTRL_REQ_TYPE,
            TCP_STREAM_CTRL_RSP_TYPE,
            req,
            options.timeoutMs ?? 2000,
            STREAM_SUBCMD_MEM_OP_BATCH
        );
        return parseStreamMemBatchRsp(rsp);
    }

    async transferAbort() {
        if (!this.isOpen) return;
        const frame = encodeTcpDapPacket(Buffer.from([0x07]), TCP_REQ_TYPE, 0);
        try {
            this._socket.write(frame);
        } catch {
            // Best-effort fire-and-forget abort; firmware emits no reply for DAP_TransferAbort.
        }
    }

    /**
     * Sends a single CMSIS-DAP command packet over the Wi-Fi TCP link.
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
        return this._exchange(TCP_REQ_TYPE, TCP_RSP_TYPE, trimmed, this.ioTimeoutMs);
    }

    async close() {
        if (this._closed) return;
        if (this._socket && this._streamActive && !this._closing) {
            await this._exchange(
                TCP_STREAM_CTRL_REQ_TYPE,
                TCP_STREAM_CTRL_RSP_TYPE,
                Buffer.from([STREAM_SUBCMD_STOP]),
                400,
                STREAM_SUBCMD_STOP
            ).catch(() => {});
            this._streamActive = false;
        }
        this._closing = true;
        this._closed = true;
        const waiter = this._inflight;
        this._inflight = null;
        if (waiter) waiter.fail(nearDapError("NEARDAP_CLOSED", "Near-DAP Wi-Fi transport closed"));
        this._retireSocket();
        this.lastStatus = this._buildStatus();
    }
}

module.exports = { NearDapWifiTransport, resolveWifiEndpoint };
