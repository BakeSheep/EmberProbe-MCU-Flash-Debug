"use strict";

const net = require("net");
const { openSerialPort } = require("../hardware/serialTransport");

const FRAME_CMD = 0x88;
const OP_HELLO = 0x00;
const OP_CONFIG = 0x01;
const OP_EXCHANGE = 0x02;
const OP_CLOSE = 0x03;
const MAX_CHUNK = 768;
const MAX_TX_QUEUE = 64 * 1024;
const MAX_RX_BUFFER = 256 * 1024;

const PARITY_TO_WIRE = Object.freeze({ none: 0, odd: 1, even: 2 });
const PARITY_FROM_WIRE = Object.freeze({ 0: "none", 1: "odd", 2: "even" });

function normalizeUartConfig(input = {}) {
    const baud = Number(input.baud);
    const dataBits = Number(input.dataBits ?? 8);
    const parity = String(input.parity ?? "none").toLowerCase();
    const stopBits = Number(input.stopBits ?? 1);
    if (!Number.isInteger(baud) || baud < 300 || baud > 10_000_000) {
        throw Object.assign(new Error("串口波特率必须在 300 到 10000000 之间"), {
            code: "KITTYLINK_UART_CONFIG"
        });
    }
    if (!Number.isInteger(dataBits) || dataBits < 5 || dataBits > 8) {
        throw Object.assign(new Error("串口数据位必须是 5、6、7 或 8"), { code: "KITTYLINK_UART_CONFIG" });
    }
    if (!(parity in PARITY_TO_WIRE)) {
        throw Object.assign(new Error("串口校验位只支持 none、odd、even"), {
            code: "KITTYLINK_UART_CONFIG"
        });
    }
    if (stopBits !== 1 && stopBits !== 2) {
        throw Object.assign(new Error("串口停止位只支持 1 或 2"), { code: "KITTYLINK_UART_CONFIG" });
    }
    return { baud, dataBits, parity, stopBits };
}

function configWireValue(config) {
    const cfg = normalizeUartConfig(config);
    return {
        baud: cfg.baud,
        dataBits: cfg.dataBits,
        parity: PARITY_TO_WIRE[cfg.parity],
        stopBits: cfg.stopBits === 2 ? 2 : 0
    };
}

function encodeHelloRequest() {
    return Buffer.from([FRAME_CMD, OP_HELLO]);
}

function encodeConfigRequest(config) {
    const wire = configWireValue(config);
    const out = Buffer.alloc(9);
    out[0] = FRAME_CMD;
    out[1] = OP_CONFIG;
    out.writeUInt32LE(wire.baud >>> 0, 2);
    out[6] = wire.dataBits;
    out[7] = wire.parity;
    out[8] = wire.stopBits;
    return out;
}

function encodeCloseRequest() {
    return Buffer.from([FRAME_CMD, OP_CLOSE]);
}

function encodeExchangeRequest(tx, rxCapacity = MAX_CHUNK) {
    const data = Buffer.isBuffer(tx) ? tx : Buffer.from(tx || []);
    if (data.length > MAX_CHUNK) {
        throw Object.assign(new Error(`单次串口发送不能超过 ${MAX_CHUNK} 字节`), {
            code: "KITTYLINK_UART_CONFIG"
        });
    }
    const capacity = Math.max(0, Math.min(MAX_CHUNK, Math.floor(Number(rxCapacity) || 0)));
    const out = Buffer.alloc(6 + data.length);
    out[0] = FRAME_CMD;
    out[1] = OP_EXCHANGE;
    out.writeUInt16LE(data.length, 2);
    out.writeUInt16LE(capacity, 4);
    data.copy(out, 6);
    return out;
}

function assertVendorReply(body, expectedOp) {
    if (!Buffer.isBuffer(body) || body.length < 2 || body[0] !== FRAME_CMD) {
        if (Buffer.isBuffer(body) && body[0] === 0xff) {
            throw Object.assign(new Error("接收端固件不支持 KittyLink 目标串口命令 0x88，请更新发送端和接收端固件"), {
                code: "KITTYLINK_UART_UNSUPPORTED"
            });
        }
        throw Object.assign(new Error("KittyLink 目标串口返回了无效的 0x88 应答"), {
            code: "KITTYLINK_UART_PROTOCOL"
        });
    }
    if (body[1] !== 0) {
        const status = body[1];
        const message =
            status === 1 ? "接收端拒绝了串口参数" : status === 3 ? "接收端缓冲资源不足" : "接收端串口操作失败";
        throw Object.assign(new Error(`${message}（状态 ${status}）`), {
            code: "KITTYLINK_UART_REMOTE"
        });
    }
    if (expectedOp !== undefined && body.length >= 2) {
        // The reply does not carry the op byte; expectedOp is only used by callers that
        // check lengths. Kept for readability of protocol call sites.
        void expectedOp;
    }
}

function parseConfigReply(body) {
    assertVendorReply(body);
    if (body.length < 7) {
        throw Object.assign(new Error("KittyLink 串口配置应答过短"), { code: "KITTYLINK_UART_PROTOCOL" });
    }
    return {
        baud: body.readUInt32LE(2),
        flags: body[6]
    };
}

function parseExchangeReply(body) {
    assertVendorReply(body);
    if (body.length < 6) {
        throw Object.assign(new Error("KittyLink 串口交换应答过短"), { code: "KITTYLINK_UART_PROTOCOL" });
    }
    const accepted = body.readUInt16LE(2);
    const received = body.readUInt16LE(4);
    if (accepted > MAX_CHUNK || received > MAX_CHUNK || body.length < 6 + received) {
        throw Object.assign(new Error("KittyLink 串口交换应答长度不合法"), {
            code: "KITTYLINK_UART_PROTOCOL"
        });
    }
    return {
        accepted,
        received: Buffer.from(body.subarray(6, 6 + received))
    };
}

function defaultOpenSerial(port, baud) {
    return openSerialPort(port, baud);
}

function sleep(ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
    });
}

class BufferQueue {
    constructor(limit) {
        this.limit = limit;
        this.chunks = [];
        this.length = 0;
        this.dropped = 0;
    }

    push(chunk) {
        if (!chunk || !chunk.length) return 0;
        const data = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk);
        if (data.length > this.limit) {
            const tail = data.subarray(data.length - this.limit);
            this.dropped += this.length + data.length - tail.length;
            this.chunks = [Buffer.from(tail)];
            this.length = this.limit;
            return tail.length;
        }
        this.chunks.push(data);
        this.length += data.length;
        while (this.length > this.limit) {
            const excess = this.length - this.limit;
            const first = this.chunks[0];
            if (first.length <= excess) {
                this.chunks.shift();
                this.length -= first.length;
                this.dropped += first.length;
            } else {
                this.chunks[0] = first.subarray(excess);
                this.length -= excess;
                this.dropped += excess;
            }
        }
        return data.length;
    }

    peek(maxBytes) {
        if (!this.length) return Buffer.alloc(0);
        const want = Math.max(0, Math.min(this.length, Math.floor(maxBytes)));
        if (want === 0) return Buffer.alloc(0);
        const parts = [];
        let remaining = want;
        for (const chunk of this.chunks) {
            const take = Math.min(remaining, chunk.length);
            parts.push(chunk.subarray(0, take));
            remaining -= take;
            if (remaining === 0) break;
        }
        return parts.length === 1 ? parts[0] : Buffer.concat(parts, want);
    }

    take(maxBytes) {
        const want = Math.max(0, Math.min(this.length, Math.floor(maxBytes)));
        if (want === 0) return Buffer.alloc(0);
        const parts = [];
        let remaining = want;
        while (remaining > 0 && this.chunks.length) {
            const first = this.chunks[0];
            if (first.length <= remaining) {
                parts.push(first);
                this.chunks.shift();
                remaining -= first.length;
                this.length -= first.length;
            } else {
                parts.push(first.subarray(0, remaining));
                this.chunks[0] = first.subarray(remaining);
                this.length -= remaining;
                remaining = 0;
            }
        }
        return parts.length === 1 ? parts[0] : Buffer.concat(parts, want - remaining);
    }

    clear() {
        this.chunks = [];
        this.length = 0;
    }
}

class KittyLinkUartSession {
    /** @param {any} [options] */
    constructor(options = {}) {
        const {
            exchange,
            probeBusy = () => false,
            getConfig = () => ({ baud: 115200, dataBits: 8, parity: "none", stopBits: 1 }),
            getLocalPort = () => "",
            openSerial = defaultOpenSerial,
            onStatus = () => {},
            log = () => {},
            clock = () => Date.now()
        } = options;
        this.exchange = exchange;
        this.probeBusy = probeBusy;
        this.getConfig = getConfig;
        this.getLocalPort = getLocalPort;
        this.openSerial = openSerial;
        this.onStatus = onStatus;
        this.log = log;
        this.clock = clock;
        this._running = false;
        this._loopToken = 0;
        this._configured = false;
        this._tx = new BufferQueue(MAX_TX_QUEUE);
        this._rx = new BufferQueue(MAX_RX_BUFFER);
        this._waiters = [];
        this._tcpServer = null;
        this._tcpPort = 0;
        this._sockets = new Set();
        this._serial = null;
        this._serialOpen = false;
        this._serialPort = "";
        this._serialRetryAt = 0;
        this._serialLoopToken = 0;
        this._state = "stopped";
        this._reason = "";
        this._lastError = "";
        this._bytesIn = 0;
        this._bytesOut = 0;
        this._lastActivityAt = 0;
        this._lastDataAt = 0;
        this._configKey = "";
        this._statusTimer = null;
    }

    status() {
        const cfg = normalizeUartConfig(this.getConfig());
        return {
            running: this._running,
            state: this._state,
            reason: this._reason,
            lastError: this._lastError,
            configured: this._configured,
            virtualComPort: this._serialPort,
            serialOpen: this._serialOpen,
            tcpEndpoint: this._tcpPort ? `127.0.0.1:${this._tcpPort}` : "",
            baud: cfg.baud,
            dataBits: cfg.dataBits,
            parity: cfg.parity,
            stopBits: cfg.stopBits,
            rxBuffered: this._rx.length,
            txQueued: this._tx.length,
            txDropped: this._tx.dropped,
            rxDropped: this._rx.dropped,
            bytesIn: this._bytesIn,
            bytesOut: this._bytesOut
        };
    }

    _setState(state, reason = "") {
        if (this._state === state && this._reason === reason) return;
        this._state = state;
        this._reason = reason;
        this._emitStatus();
    }

    _emitStatus() {
        this.onStatus(this.status());
    }

    _scheduleStatus() {
        if (this._statusTimer) return;
        this._statusTimer = setTimeout(() => {
            this._statusTimer = null;
            this._emitStatus();
        }, 100);
        this._statusTimer.unref?.();
    }

    async start() {
        if (this._running) return this.status();
        this._running = true;
        this._configured = false;
        this._lastError = "";
        this._state = "starting";
        this._emitStatus();
        await this._startTcpServer();
        await this._ensureLocalPort();
        const token = ++this._loopToken;
        void this._loop(token);
        return this.status();
    }

    async stop({ sendClose = true } = {}) {
        if (!this._running) return;
        this._running = false;
        this._loopToken += 1;
        this._configured = false;
        if (this._statusTimer) {
            clearTimeout(this._statusTimer);
            this._statusTimer = null;
        }
        if (sendClose) {
            await this.exchange(encodeCloseRequest(), 1500).catch(() => {});
        }
        await this._closeSerial();
        for (const socket of [...this._sockets]) socket.destroy();
        this._sockets.clear();
        if (this._tcpServer) {
            const server = this._tcpServer;
            this._tcpServer = null;
            await new Promise((resolve) => server.close(() => resolve(undefined)));
        }
        this._tcpPort = 0;
        for (const waiter of this._waiters.splice(0)) {
            clearTimeout(waiter.timer);
            waiter.resolve(Buffer.alloc(0));
        }
        this._state = "stopped";
        this._reason = "";
        this._emitStatus();
    }

    reset() {
        this._configured = false;
        this._lastError = "";
        this._lastActivityAt = 0;
    }

    async configure() {
        this._configured = false;
        this._configKey = "";
        await this._ensureLocalPort();
        this._emitStatus();
        return this.status();
    }

    write(data) {
        if (!this._running) {
            throw Object.assign(new Error("KittyLink 串口尚未打开"), { code: "KITTYLINK_UART_CLOSED" });
        }
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8");
        if (!chunk.length) return 0;
        this._tx.push(chunk);
        this._lastActivityAt = this.clock();
        this._scheduleStatus();
        return chunk.length;
    }

    async read({ maxBytes = 4096, timeoutMs = 0 } = {}) {
        const limit = Math.max(1, Math.min(65536, Math.floor(Number(maxBytes) || 4096)));
        if (this._rx.length) return this._rx.take(limit);
        const timeout = Math.max(0, Math.min(30000, Math.floor(Number(timeoutMs) || 0)));
        if (!timeout || !this._running) return Buffer.alloc(0);
        this._lastActivityAt = this.clock();
        return new Promise((resolve) => {
            const waiter = {
                maxBytes: limit,
                resolve,
                timer: setTimeout(() => {
                    const index = this._waiters.indexOf(waiter);
                    if (index >= 0) this._waiters.splice(index, 1);
                    resolve(Buffer.alloc(0));
                }, timeout)
            };
            waiter.timer.unref?.();
            this._waiters.push(waiter);
        });
    }

    _resolveWaiters() {
        while (this._waiters.length && this._rx.length) {
            const waiter = this._waiters.shift();
            clearTimeout(waiter.timer);
            waiter.resolve(this._rx.take(waiter.maxBytes));
        }
    }

    async _startTcpServer() {
        if (this._tcpServer) return;
        const server = net.createServer((socket) => {
            if (!this._running) {
                socket.destroy();
                return;
            }
            this._sockets.add(socket);
            socket.setNoDelay(true);
            this._lastActivityAt = this.clock();
            socket.on("data", (chunk) => this.write(chunk));
            socket.on("error", () => {});
            socket.on("close", () => this._sockets.delete(socket));
            this._emitStatus();
        });
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
                server.removeListener("error", reject);
                resolve(undefined);
            });
        });
        this._tcpServer = server;
        const address = server.address();
        this._tcpPort = typeof address === "object" && address ? address.port : 0;
    }

    async _ensureLocalPort() {
        const port = String(this.getLocalPort() || "").trim();
        if (!port) {
            if (this._serial || this._serialOpen) await this._closeSerial();
            if (this._serialPort) {
                this._serialPort = "";
                this._emitStatus();
            }
            return;
        }
        if (port === this._serialPort && this._serialOpen) return;
        await this._closeSerial();
        this._serialPort = port;
        if (!this._running) return;
        const now = this.clock();
        if (now < this._serialRetryAt) return;
        try {
            const cfg = normalizeUartConfig(this.getConfig());
            const serial = this.openSerial(port, cfg.baud);
            this._serial = serial;
            this._serialOpen = true;
            this._serialRetryAt = 0;
            const token = ++this._serialLoopToken;
            void this._serialReadLoop(serial, token);
            this.log(`KittyLink virtual COM ${port} opened at ${cfg.baud} baud`);
        } catch (error) {
            this._serialOpen = false;
            this._serial = null;
            this._serialRetryAt = now + 3000;
            this._lastError = `无法打开虚拟串口 ${port}：${error.message}`;
            this.log(this._lastError);
        }
        this._emitStatus();
    }

    async _closeSerial() {
        this._serialLoopToken += 1;
        const serial = this._serial;
        this._serial = null;
        this._serialOpen = false;
        if (!serial) return;
        await Promise.resolve(serial.close?.()).catch(() => {});
    }

    async _serialReadLoop(serial, token) {
        while (this._running && this._serial === serial && this._serialOpen && token === this._serialLoopToken) {
            try {
                if (this._tx.length > 32 * 1024) {
                    await sleep(10);
                    continue;
                }
                const chunk = await serial.readSome(4096);
                if (chunk?.length) this.write(chunk);
            } catch (error) {
                if (this._serial === serial) {
                    this._lastError = `虚拟串口读取失败：${error.message}`;
                    this.log(this._lastError);
                    await this._closeSerial();
                    this._serialRetryAt = this.clock() + 3000;
                    this._emitStatus();
                }
                return;
            }
        }
    }

    _deliverIncoming(data) {
        if (!data?.length) return;
        this._bytesIn += data.length;
        this._lastDataAt = this.clock();
        this._lastActivityAt = this._lastDataAt;
        this._rx.push(data);
        this._resolveWaiters();
        if (this._serial && this._serialOpen) {
            this._serial.write(data).catch((error) => {
                this._lastError = `虚拟串口写入失败：${error.message}`;
                this.log(this._lastError);
                this._emitStatus();
            });
        }
        for (const socket of this._sockets) {
            if (!socket.destroyed) socket.write(data);
        }
        this._scheduleStatus();
    }

    _idleDelay(cfg) {
        // Keep about half of the receiver's 2048-byte ring as an idle safety margin.
        const bytesPerSecond = cfg.baud / 10;
        const interval = Math.floor((1024 / Math.max(1, bytesPerSecond)) * 1000);
        return Math.max(8, Math.min(60, interval));
    }

    _recentlyActive() {
        const now = this.clock();
        return (
            this._tx.length > 0 || this._sockets.size > 0 || now - this._lastDataAt < 2500 || this._waiters.length > 0
        );
    }

    async _loop(token) {
        while (this._running && token === this._loopToken) {
            const cfg = normalizeUartConfig(this.getConfig());
            let delay = this._idleDelay(cfg);
            try {
                await this._ensureLocalPort();
                if (!this._configured) {
                    const configured = await this._sendConfig(cfg);
                    if (configured.wait) {
                        this._setState("waiting", "探针正在烧录、调试或采样，串口等待空闲");
                        delay = configured.retryMs;
                    } else {
                        this._configured = true;
                        this._lastError = "";
                        this._setState("ready", "");
                        delay = 2;
                    }
                } else if (this.probeBusy()) {
                    this._setState("waiting", "探针正在烧录、调试或采样，串口等待空闲");
                    delay = 60;
                } else {
                    const result = await this._exchangeOnce(cfg);
                    if (result.wait) {
                        this._setState("waiting", "等待当前无线调试操作让出串口");
                        delay = result.retryMs;
                    } else if (this._state !== "ready") {
                        this._setState("ready", "");
                    }
                    if (this._recentlyActive()) delay = Math.min(delay, 15);
                }
            } catch (error) {
                this._lastError = error?.message || String(error);
                this._configured = false;
                this._setState("error", this._lastError);
                delay = 500;
            }
            await sleep(delay);
        }
    }

    async _sendConfig(cfg) {
        const response = await this.exchange(encodeConfigRequest(cfg), 10000);
        if (response.status === "wait") return { wait: true, retryMs: response.retryMs };
        parseConfigReply(response.body);
        return { wait: false, retryMs: 0 };
    }

    async _exchangeOnce(cfg) {
        const outgoing = this._tx.peek(MAX_CHUNK);
        const request = encodeExchangeRequest(outgoing, MAX_CHUNK);
        const response = await this.exchange(request, 10000);
        if (response.status === "wait") return { wait: true, retryMs: response.retryMs };
        const parsed = parseExchangeReply(response.body);
        if (parsed.accepted > 0) {
            this._tx.take(parsed.accepted);
            this._bytesOut += parsed.accepted;
            this._lastActivityAt = this.clock();
        }
        if (parsed.received.length) this._deliverIncoming(parsed.received);
        if (outgoing.length || parsed.received.length) this._scheduleStatus();
        void cfg;
        return { wait: false, retryMs: 0 };
    }
}

function com0comCandidates() {
    const candidates = [
        process.env.EMBERPROBE_COM0COM_SETUP,
        "C:\\Program Files (x86)\\com0com\\setupc.exe",
        "C:\\Program Files\\com0com\\setupc.exe",
        "C:\\Program Files (x86)\\com0com\\setupg.exe"
    ];
    return candidates.filter(Boolean);
}

function findCom0comSetupc(exists = require("fs").existsSync) {
    return (
        [
            process.env.EMBERPROBE_COM0COM_SETUP,
            "C:\\Program Files (x86)\\com0com\\setupc.exe",
            "C:\\Program Files\\com0com\\setupc.exe"
        ]
            .filter(Boolean)
            .find((candidate) => exists(candidate)) || ""
    );
}

function isCom0comInstalled({ exists = require("fs").existsSync } = {}) {
    return Boolean(
        findCom0comSetupc(exists) || com0comCandidates().some((candidate) => candidate && exists(candidate))
    );
}

function isWindowsComPortName(value) {
    return /^COM[1-9]\d{0,2}$/i.test(String(value || "").trim());
}

function normalizeComPortName(value) {
    const text = String(value || "")
        .trim()
        .toUpperCase();
    return isWindowsComPortName(text) ? text : "";
}

module.exports = {
    FRAME_CMD,
    OP_HELLO,
    OP_CONFIG,
    OP_EXCHANGE,
    OP_CLOSE,
    MAX_CHUNK,
    PARITY_FROM_WIRE,
    BufferQueue,
    normalizeUartConfig,
    configWireValue,
    encodeHelloRequest,
    encodeConfigRequest,
    encodeCloseRequest,
    encodeExchangeRequest,
    parseConfigReply,
    parseExchangeReply,
    KittyLinkUartSession,
    findCom0comSetupc,
    isCom0comInstalled,
    isWindowsComPortName,
    normalizeComPortName
};
