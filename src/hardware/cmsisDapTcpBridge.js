"use strict";

const net = require("net");

const TCP_SIGNATURE = 0x00504144; // "DAP\0" little-endian
const TCP_REQ_TYPE = 1;
const TCP_RSP_TYPE = 2;
const DEFAULT_MAX_TCP_PAYLOAD = 1452;

const CLIENT_IDLE_WAIT_TIMEOUT_MS = 5000;
// Optional DAP_Info padding for DAPP v1 negotiation. The target always sees standard two-byte requests.
const PIPELINE_V1 = Buffer.from([0x44, 0x41, 0x50, 0x50, 1]);
const PACKET_SIZE = Buffer.from([0, 0xff]);
const SIZE_1024 = Buffer.from([0, 2, 0, 4]);
const PIPELINE_ACK = Buffer.concat([Buffer.from([0, 0xfe]), PIPELINE_V1]);

/**
 * Encodes a CMSIS-DAP TCP packet matching OpenOCD's `cmsis_dap_tcp` protocol.
 * @param {Buffer | Uint8Array} payload
 * @param {number} [pktType]
 * @param {number} [flags]
 */
function encodeTcpDapPacket(payload, pktType = TCP_REQ_TYPE, flags = 0) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const frame = Buffer.allocUnsafe(8 + body.length);
    frame.writeUInt32LE(TCP_SIGNATURE, 0);
    frame.writeUInt16LE(body.length, 4);
    frame[6] = pktType & 0xff;
    frame[7] = flags & 0xff;
    body.copy(frame, 8);
    return frame;
}

/**
 * Stateful streaming parser for CMSIS-DAP TCP frames ("DAP\0" + u16le len + u8 type + u8 flags).
 */
class TcpDapFrameParser {
    /** @param {{ maxPayload?: number, errorCode?: string }} [options] */
    constructor(options = {}) {
        this.maxPayload = options.maxPayload ?? DEFAULT_MAX_TCP_PAYLOAD;
        this.errorCode = options.errorCode || "TCP_DAP_PROTOCOL";
        this._chunks = [];
        this._length = 0;
        this._buf = Buffer.alloc(0);
    }

    get bufferedBytes() {
        return this._buf.length + this._length;
    }

    clear() {
        this._chunks = [];
        this._length = 0;
        this._buf = Buffer.alloc(0);
    }

    /** @param {Buffer | Uint8Array} chunk */
    push(chunk) {
        if (!chunk || !chunk.length) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        this._chunks.push(buf);
        this._length += buf.length;
    }

    _compact() {
        if (!this._chunks.length) return;
        this._buf = this._buf.length ? Buffer.concat([this._buf, ...this._chunks]) : Buffer.concat(this._chunks);
        this._chunks = [];
        this._length = 0;
    }

    /** @returns {{ type: number, flags: number, payload: Buffer } | null} */
    popFrame() {
        if (this._chunks.length) this._compact();
        if (this._buf.length < 8) return null;
        const sig = this._buf.readUInt32LE(0);
        if (sig !== TCP_SIGNATURE) {
            throw Object.assign(new Error(`Invalid CMSIS-DAP TCP signature: 0x${sig.toString(16)}`), {
                code: this.errorCode
            });
        }
        const length = this._buf.readUInt16LE(4);
        if (length > this.maxPayload) {
            throw Object.assign(new Error(`CMSIS-DAP TCP frame too large: ${length} > ${this.maxPayload}`), {
                code: this.errorCode
            });
        }
        const total = 8 + length;
        if (this._buf.length < total) return null;
        const type = this._buf[6];
        const flags = this._buf[7];
        const payload = Buffer.from(this._buf.subarray(8, total));
        this._buf = this._buf.subarray(total);
        return { type, flags, payload };
    }
}

/**
 * Localhost CMSIS-DAP TCP bridge matching OpenOCD's `cmsis_dap_backend tcp` protocol (with optional DAPP v1).
 * Serves one client at a time with an explicit idle -> active -> closing state machine
 * so stateful SWD sequences and trailing disconnects never interleave across reconnects.
 */
class CmsisDapTcpBridge {
    /**
     * @param {{
     *   transport: { dapExchange: (req: Buffer) => Promise<Buffer>, transferAbort?: () => Promise<void>, packetSize?: number, packetCount?: number },
     *   host?: string,
     *   port?: number,
     *   maxPacketCount?: number,
     *   negotiatedLimit?: number,
     *   maxPacketSize?: number,
     *   pipelineReady?: () => Promise<boolean | number>,
     *   onError?: (err: Error) => void
     * }} options
     */
    constructor({
        transport,
        host = "127.0.0.1",
        port = 0,
        maxPacketCount = 1,
        negotiatedLimit = 1,
        maxPacketSize = 0,
        pipelineReady,
        onError
    }) {
        this.transport = transport;
        this.host = host;
        this.port = port;
        this.maxPacketCount = Math.max(1, Math.floor(Number(maxPacketCount) || 1));
        this.negotiatedLimit = Math.min(4, Math.max(1, Math.floor(negotiatedLimit) || 1));
        const packetLimit = Math.floor(Number(maxPacketSize) || 0);
        this.maxPacketSize = packetLimit > 0 ? packetLimit : 0;
        this.pipelineReady = pipelineReady;
        this.onError = onError || null;
        this.lastError = null;
        this.lastConnectionTelemetry = null;
        this.boundPort = 0;
        this._server = null;
        /** @type {"idle" | "active" | "closing"} */
        this._clientState = "idle";
        this._activeSocket = null;
        this._activeChain = Promise.resolve();
        this._closingPromise = null;
        this._idleWaiters = new Set();
        this._closed = false;
    }

    async start() {
        if (this._server) return this.boundPort;
        return new Promise((resolve, reject) => {
            const server = net.createServer((socket) => {
                void this._acceptClient(socket);
            });
            server.once("error", reject);
            server.listen(this.port, this.host, () => {
                server.removeListener("error", reject);
                this._server = server;
                const addr = server.address();
                this.boundPort = typeof addr === "object" && addr ? addr.port : this.port;
                resolve(this.boundPort);
            });
        });
    }

    _isIdle() {
        return this._clientState === "idle";
    }

    async _acceptClient(socket) {
        // Rejected or reset client sockets must never surface as an unhandled extension-host error.
        socket.on("error", () => {});
        if (this._closed) {
            socket.destroy();
            return;
        }
        if (!this._isIdle()) {
            socket.pause();
            const deadline = Date.now() + CLIENT_IDLE_WAIT_TIMEOUT_MS;
            while (!this._closed && !this._isIdle() && Date.now() < deadline) {
                await this._waitForIdle(deadline - Date.now());
            }
            if (this._closed || !this._isIdle() || socket.destroyed) {
                socket.destroy();
                return;
            }
            socket.resume();
        }
        this._handleClient(socket);
    }

    _waitForIdle(timeoutMs) {
        if (this._isIdle()) return Promise.resolve(true);
        return new Promise((resolve) => {
            const waiter = { resolve, timer: null };
            waiter.timer = setTimeout(
                () => {
                    this._idleWaiters.delete(waiter);
                    resolve(false);
                },
                Math.max(1, timeoutMs)
            );
            waiter.timer.unref?.();
            this._idleWaiters.add(waiter);
        });
    }

    _notifyIdle() {
        for (const waiter of this._idleWaiters) {
            clearTimeout(waiter.timer);
            this._idleWaiters.delete(waiter);
            waiter.resolve(true);
        }
    }

    _handleClient(socket) {
        this.lastError = null;
        this._clientState = "active";
        this._activeSocket = socket;
        socket.setNoDelay(true);
        const maxLen = Math.max(this.maxPacketSize || this.transport.packetSize || 1024, 512);
        let windowSize = Math.max(1, Math.min(this.maxPacketCount, this.transport.packetCount || 1));
        let offer = 0;
        let offered = false;
        let rxBuf = Buffer.alloc(0);
        let chain = Promise.resolve();
        /** @type {Buffer[]} */
        const pendingQueue = [];
        let inFlight = 0;
        let peakInFlight = 0;
        let requestsHandled = 0;
        /** @type {number[]} */
        const packetCountReplies = [];
        let paused = false;
        let handledAny = false;
        let cleaned = false;
        const telemetry = {
            offeredLimit: 1,
            clientAckedDappV1: false,
            finalPacketCount: windowSize,
            peakInFlight: 0,
            requestsHandled: 0,
            packetCountReplies
        };
        this.lastConnectionTelemetry = telemetry;

        const updateBackpressure = () => {
            if (socket.destroyed || this._closed) return;
            const saturated = inFlight >= windowSize || pendingQueue.length > 0;
            if (saturated && !paused) {
                paused = true;
                socket.pause();
            } else if (!saturated && paused) {
                paused = false;
                socket.resume();
            }
        };

        const pump = () => {
            while (!cleaned && !socket.destroyed && !this._closed && inFlight < windowSize && pendingQueue.length > 0) {
                const req = /** @type {Buffer} */ (pendingQueue.shift());
                const isPktCountQuery = req.length >= 2 && req[0] === 0x00 && req[1] === 0xfe;
                const ack = isPktCountQuery && req.equals(PIPELINE_ACK);
                inFlight++;
                if (inFlight > peakInFlight) {
                    peakInFlight = inFlight;
                    telemetry.peakInFlight = peakInFlight;
                }
                requestsHandled++;
                telemetry.requestsHandled = requestsHandled;
                let exchangePromise;
                try {
                    exchangePromise = Promise.resolve(this.transport.dapExchange(ack ? req.subarray(0, 2) : req));
                } catch (err) {
                    exchangePromise = Promise.reject(err);
                }
                const settledPromise = exchangePromise.then(
                    (rsp) => ({ ok: true, rsp }),
                    (err) => ({ ok: false, err })
                );
                chain = chain
                    .then(async () => {
                        const outcome = await settledPromise;
                        if (socket.destroyed || this._closed || cleaned) return;
                        if (!outcome.ok) {
                            this.lastError = outcome.err;
                            this.onError?.(outcome.err);
                            pendingQueue.length = 0;
                            socket.destroy();
                            return;
                        }
                        let rsp = outcome.rsp;
                        const advertisedSize1024 = rsp.equals(SIZE_1024);
                        if (
                            this.maxPacketSize &&
                            req.length === 2 &&
                            req[0] === 0x00 &&
                            req[1] === 0xff &&
                            rsp.length >= 4 &&
                            rsp[0] === 0x00 &&
                            rsp[1] === 0x02 &&
                            rsp.readUInt16LE(2) > this.maxPacketSize
                        ) {
                            rsp = Buffer.from(rsp);
                            rsp.writeUInt16LE(this.maxPacketSize, 2);
                        }
                        if (req[0] === 0 && req[1] === 0xff) {
                            if (!offer && req.equals(PACKET_SIZE) && this.negotiatedLimit > 1) {
                                const ready = await this.pipelineReady?.().catch(() => false);
                                if (socket.destroyed || this._closed || cleaned) return;
                                const requested =
                                    typeof ready === "number"
                                        ? Math.max(1, Math.floor(ready))
                                        : ready
                                          ? this.negotiatedLimit
                                          : 1;
                                offer =
                                    requested > 1
                                        ? Math.min(requested, this.negotiatedLimit, this.transport.packetCount || 1)
                                        : 1;
                            }
                            offered = offer > 1 && req.equals(PACKET_SIZE) && advertisedSize1024;
                            telemetry.offeredLimit = offered ? offer : 1;
                            if (offered) rsp = Buffer.concat([rsp, PIPELINE_V1]);
                        } else if (isPktCountQuery) {
                            if (offered && ack && rsp[0] === 0 && rsp[1] === 1 && rsp[2] > 0) {
                                windowSize = Math.min(offer, rsp[2]);
                                telemetry.clientAckedDappV1 = true;
                            }
                            offered = false;
                        }
                        inFlight--;
                        if (isPktCountQuery && rsp.length >= 3 && rsp[0] === 0x00 && rsp[1] === 0x01) {
                            if (rsp[2] > windowSize) {
                                rsp = Buffer.concat([Buffer.from([0x00, 0x01, windowSize]), rsp.subarray(3)]);
                            }
                            telemetry.finalPacketCount = rsp[2];
                            packetCountReplies.push(rsp[2]);
                        }
                        if (!socket.destroyed && !this._closed) {
                            socket.write(encodeTcpDapPacket(rsp, TCP_RSP_TYPE));
                        }
                        pump();
                    })
                    .catch((err) => {
                        this.lastError = err;
                        this.onError?.(err);
                        pendingQueue.length = 0;
                        socket.destroy();
                    });
                this._activeChain = chain;
            }
            updateBackpressure();
        };

        const enqueuePacket = (req) => {
            handledAny = true;
            if (req.length === 1 && req[0] === 0x07) {
                if (typeof this.transport.transferAbort === "function") {
                    void this.transport.transferAbort().catch(() => {});
                } else {
                    void this.transport.dapExchange(req).catch(() => {});
                }
                return;
            }
            pendingQueue.push(req);
            pump();
        };

        socket.on("data", (chunk) => {
            rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
            while (rxBuf.length >= 8) {
                const sig = rxBuf.readUInt32LE(0);
                const len = rxBuf.readUInt16LE(4);
                const type = rxBuf[6];
                if (sig !== TCP_SIGNATURE || type !== TCP_REQ_TYPE || len < 1 || len > maxLen) {
                    socket.destroy();
                    return;
                }
                if (rxBuf.length < 8 + len) break;
                const req = Buffer.from(rxBuf.subarray(8, 8 + len));
                rxBuf = rxBuf.length > 8 + len ? rxBuf.subarray(8 + len) : Buffer.alloc(0);
                enqueuePacket(req);
            }
        });

        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            pendingQueue.length = 0;
            this._clientState = "closing";
            const closingTask = (async () => {
                try {
                    await chain.catch(() => {});
                    if (handledAny && !this._closed) {
                        await this.transport.dapExchange(Buffer.from([0x03])).catch(() => {});
                    }
                } finally {
                    if (this._activeSocket === socket) this._activeSocket = null;
                    this._clientState = "idle";
                    if (this._closingPromise === closingTask) this._closingPromise = null;
                    this._notifyIdle();
                }
            })();
            this._closingPromise = closingTask;
        };
        socket.on("close", cleanup);
        socket.on("error", cleanup);
    }

    async stop() {
        this._closed = true;
        this._notifyIdle();
        if (this._activeSocket) {
            this._activeSocket.destroy();
        }
        const server = this._server;
        this._server = null;
        if (server) {
            await new Promise((resolve) => server.close(() => resolve(undefined)));
        }
        if (this._closingPromise) {
            await this._closingPromise.catch(() => {});
        }
        await this._activeChain.catch(() => {});
        this._activeSocket = null;
        this._clientState = "idle";
        this._notifyIdle();
    }
}

module.exports = {
    TCP_SIGNATURE,
    TCP_REQ_TYPE,
    TCP_RSP_TYPE,
    encodeTcpDapPacket,
    TcpDapFrameParser,
    CmsisDapTcpBridge
};
