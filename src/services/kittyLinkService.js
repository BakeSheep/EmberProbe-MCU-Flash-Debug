"use strict";
/* eslint-disable max-lines */

const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const yauzl = require("yauzl");
const { CmsisDapTcpBridge } = require("../hardware/cmsisDapTcpBridge");
const {
    KittyLinkUartSession,
    findCom0comSetupc,
    normalizeComPortName,
    normalizeUartConfig
} = require("./kittyLinkUartService");
const { readSlotBindings, resolveSlotBinding } = require("./kittyLinkBindings");

const COM0COM_DOWNLOAD_URL =
    "https://sourceforge.net/projects/com0com/files/com0com/3.0.0.0/com0com-3.0.0.0-i386-and-x64-signed.zip/download";
const COM0COM_ZIP_SHA256 = "6e5d4359865277430d4ae88c73fb7e648a0ed8e81aea5002478179cfcb0bb0e1";
const COM0COM_X64_EXE_SHA256 = "26486b28604b49a9008c54feb11b9ece0008a8287e5ca0f0bcf2a62f4317128f";
// A 0x87 Hub frame is 1024 bytes including its 5-byte header, leaving 1019 bytes
// for the encapsulated CMSIS-DAP packet.
const KITTYLINK_MAX_DAP_PACKET = 1019;

const FRAME_MAGIC = Buffer.from("KLY1", "ascii");
const MAX_FRAME = 64 * 1024;
const MAX_KITTYLINK_IN_FLIGHT = 4;
const FRAME = Object.freeze({
    HELLO: 0x01,
    LEASE: 0x02,
    RELEASE: 0x03,
    SLOTS: 0x04,
    DAP: 0x05,
    PING: 0x06,
    MANAGE: 0x07,
    UART: 0x08,
    HELLO_RESPONSE: 0x81,
    LEASE_RESPONSE: 0x82,
    RELEASE_RESPONSE: 0x83,
    SLOTS_RESPONSE: 0x84,
    DAP_RESPONSE: 0x85,
    PING_RESPONSE: 0x86,
    MANAGE_RESPONSE: 0x87,
    UART_RESPONSE: 0x88
});

function encodeFrame(type, payload = Buffer.alloc(0)) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    if (body.length > MAX_FRAME) throw new Error(`KittyLink frame exceeds ${MAX_FRAME} bytes`);
    const header = Buffer.alloc(9);
    FRAME_MAGIC.copy(header, 0);
    header[4] = type & 0xff;
    header.writeUInt32LE(body.length, 5);
    return Buffer.concat([header, body]);
}

function clampDapInfoPacketSize(request, response) {
    if (
        request.length < 2 ||
        request[0] !== 0x00 ||
        request[1] !== 0xff ||
        response.length < 4 ||
        response[0] !== 0x00 ||
        response[1] !== 0x02
    ) {
        return response;
    }
    if (response.readUInt16LE(2) <= KITTYLINK_MAX_DAP_PACKET) return response;
    const clamped = Buffer.from(response);
    clamped.writeUInt16LE(KITTYLINK_MAX_DAP_PACKET, 2);
    return clamped;
}

function frameError(message, code = "KITTYLINK_PROTOCOL") {
    return Object.assign(new Error(message), { code });
}

class KittyLinkConnection {
    constructor(socket) {
        this.socket = socket;
        this._buffer = Buffer.alloc(0);
        this._queue = [];
        this._inflight = [];
        this._closed = false;
        this._closeError = null;
        socket.setNoDelay(true);
        socket.on("data", (chunk) => this._onData(chunk));
        socket.on("error", (error) => this._fail(error));
        socket.on("close", () =>
            this._fail(frameError("KittyLink gateway closed the connection", "KITTYLINK_DISCONNECTED"))
        );
    }

    static connect(host, port, timeoutMs = 5000) {
        return new Promise((resolve, reject) => {
            const socket = net.createConnection({ host, port });
            const timer = setTimeout(() => {
                socket.destroy();
                reject(frameError("Timed out connecting to the KittyLink gateway", "KITTYLINK_TIMEOUT"));
            }, timeoutMs);
            socket.once("connect", () => {
                clearTimeout(timer);
                resolve(new KittyLinkConnection(socket));
            });
            socket.once("error", (error) => {
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    request(type, payload, expectedType, timeoutMs = 8000, priority = 5) {
        if (this._closed) return Promise.reject(this._closeError || frameError("KittyLink connection is closed"));
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const index = this._queue.findIndex((entry) => entry.resolve === resolve);
                if (index >= 0) {
                    this._queue.splice(index, 1);
                    reject(frameError("KittyLink request timed out", "KITTYLINK_TIMEOUT"));
                    return;
                }
                const inFlight = this._inflight.find((entry) => entry.resolve === resolve);
                if (inFlight) {
                    inFlight.timedOut = true;
                    const error = frameError("KittyLink request timed out", "KITTYLINK_TIMEOUT");
                    this._fail(error);
                    this.socket.destroy();
                }
            }, timeoutMs);
            timer.unref?.();
            this._queue.push({ type, payload, expectedType, resolve, reject, timer, priority });
            this._pump();
        });
    }

    _pump() {
        while (!this._closed && this._queue.length && this._inflight.length < MAX_KITTYLINK_IN_FLIGHT) {
            let index = 0;
            for (let i = 1; i < this._queue.length; i += 1) {
                if (this._queue[i].priority > this._queue[index].priority) index = i;
            }
            const [entry] = this._queue.splice(index, 1);
            this._inflight.push(entry);
            try {
                this.socket.write(encodeFrame(entry.type, entry.payload));
            } catch (error) {
                const activeIndex = this._inflight.indexOf(entry);
                if (activeIndex >= 0) this._inflight.splice(activeIndex, 1);
                clearTimeout(entry.timer);
                entry.reject(error);
            }
        }
    }

    _onData(chunk) {
        this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
        while (this._buffer.length >= 9) {
            if (!this._buffer.subarray(0, 4).equals(FRAME_MAGIC)) {
                this._fail(frameError("Invalid KittyLink frame signature"));
                return;
            }
            const type = this._buffer[4];
            const length = this._buffer.readUInt32LE(5);
            if (length > MAX_FRAME) {
                this._fail(frameError(`KittyLink frame length ${length} exceeds ${MAX_FRAME}`));
                return;
            }
            if (this._buffer.length < 9 + length) return;
            const payload = Buffer.from(this._buffer.subarray(9, 9 + length));
            this._buffer = this._buffer.subarray(9 + length);
            const entry = this._inflight.shift();
            if (!entry) {
                this._fail(frameError("Unexpected KittyLink response with no request in flight"));
                return;
            }
            clearTimeout(entry.timer);
            if (entry.timedOut) {
                /* Late answer after caller timeout; discard it. */
            } else if (type !== entry.expectedType) {
                entry.reject(
                    frameError(
                        `Unexpected KittyLink response 0x${type.toString(16)} (expected 0x${entry.expectedType.toString(16)})`
                    )
                );
            } else {
                entry.resolve({ type, payload });
            }
            this._pump();
        }
    }

    async hello({ client = "EmberProbe", pairingCode = "", token = "" } = {}) {
        const payload = Buffer.from(JSON.stringify({ version: 1, client, pairing_code: pairingCode, token }), "utf8");
        const frame = await this.request(FRAME.HELLO, payload, FRAME.HELLO_RESPONSE);
        const response = JSON.parse(frame.payload.toString("utf8"));
        if (!response.ok) throw frameError(response.error || "KittyLink authentication failed", "KITTYLINK_AUTH");
        return response;
    }

    async slots() {
        const frame = await this.request(FRAME.SLOTS, Buffer.alloc(0), FRAME.SLOTS_RESPONSE);
        const response = JSON.parse(frame.payload.toString("utf8"));
        if (!response.ok) throw frameError(response.error || "Cannot list KittyLink slots");
        return response.slots || [];
    }

    async manage({ action, slot = null, alias = "" }) {
        const frame = await this.request(
            FRAME.MANAGE,
            Buffer.from(JSON.stringify({ action, slot, alias }), "utf8"),
            FRAME.MANAGE_RESPONSE,
            15000
        );
        const response = JSON.parse(frame.payload.toString("utf8"));
        if (!response.ok) {
            throw frameError(response.error || `KittyLink management action '${action}' failed`, "KITTYLINK_MANAGE");
        }
        return response;
    }

    async lease(slot, { wait = false } = {}) {
        const frame = await this.request(
            FRAME.LEASE,
            Buffer.from(JSON.stringify({ slot, wait }), "utf8"),
            FRAME.LEASE_RESPONSE
        );
        const response = JSON.parse(frame.payload.toString("utf8"));
        if (!response.ok) throw frameError(response.error || `Cannot lease slot ${slot}`, "KITTYLINK_BUSY");
        return response;
    }

    async release(slot) {
        const frame = await this.request(
            FRAME.RELEASE,
            Buffer.from(JSON.stringify({ slot }), "utf8"),
            FRAME.RELEASE_RESPONSE
        );
        const response = JSON.parse(frame.payload.toString("utf8"));
        if (!response.ok) throw frameError(response.error || `Cannot release slot ${slot}`);
        return response;
    }

    async ping() {
        const frame = await this.request(FRAME.PING, Buffer.alloc(0), FRAME.PING_RESPONSE);
        return JSON.parse(frame.payload.toString("utf8"));
    }

    async dap(slot, request, timeoutMs = 12000) {
        const body = Buffer.isBuffer(request) ? request : Buffer.from(request);
        if (!body.length || body.length > 1019) throw frameError("DAP packet must contain 1..1019 bytes");
        const frame = await this.request(
            FRAME.DAP,
            Buffer.concat([Buffer.from([slot & 0xff]), body]),
            FRAME.DAP_RESPONSE,
            timeoutMs,
            10
        );
        if (!frame.payload.length) throw frameError("Empty KittyLink DAP response");
        if (frame.payload[0] !== 0) {
            throw frameError(frame.payload.subarray(1).toString("utf8") || "KittyLink DAP forwarding failed");
        }
        return clampDapInfoPacketSize(body, Buffer.from(frame.payload.subarray(1)));
    }

    /**
     * Send one target-UART request (0x88 vendor command) for the leased slot.
     * Returns { status: "ok", body } or { status: "wait", retryMs }.
     */
    async uart(slot, request, timeoutMs = 10000) {
        const body = Buffer.isBuffer(request) ? Buffer.from(request) : Buffer.from(request || []);
        if (body.length < 2 || body[0] !== 0x88) {
            throw frameError("UART request must start with 0x88 and an operation byte");
        }
        if (body.length > 1019) throw frameError("UART request is larger than 1019 bytes");
        const frame = await this.request(
            FRAME.UART,
            Buffer.concat([Buffer.from([slot & 0xff]), body]),
            FRAME.UART_RESPONSE,
            timeoutMs,
            0
        );
        if (frame.payload.length < 3) throw frameError("Malformed KittyLink UART response");
        const status = frame.payload[0];
        const retryMs = frame.payload.readUInt16LE(1);
        const payload = Buffer.from(frame.payload.subarray(3));
        if (status === 1) return { status: "wait", retryMs: Math.max(1, retryMs), body: Buffer.alloc(0) };
        if (status === 2) {
            throw frameError(payload.toString("utf8") || "KittyLink target UART request failed", "KITTYLINK_UART");
        }
        if (status !== 0) throw frameError(`Unknown KittyLink UART status ${status}`, "KITTYLINK_UART");
        return { status: "ok", retryMs: 0, body: payload };
    }

    close() {
        this._fail(frameError("KittyLink connection closed", "KITTYLINK_DISCONNECTED"));
        this.socket.destroy();
    }

    _fail(error) {
        if (this._closed) return;
        this._closed = true;
        this._closeError = error;
        for (const entry of this._inflight.splice(0)) {
            clearTimeout(entry.timer);
            entry.reject(error);
        }
        for (const entry of this._queue.splice(0)) {
            clearTimeout(entry.timer);
            entry.reject(error);
        }
    }
}

function parseGatewayAddress(value = "", { allowWildcard = false } = {}) {
    const text = String(value || "").trim();
    if (!text || text.length > 300 || /[\x00-\x1f\x7f]/.test(text))
        throw frameError("Gateway address is empty or contains control characters", "KITTYLINK_CONFIG");
    let host;
    let portText;
    const ipv6 = text.match(/^\[([^\]]+)\]:(\d+)$/);
    if (ipv6) {
        host = ipv6[1];
        portText = ipv6[2];
    } else {
        const split = text.lastIndexOf(":");
        if (split <= 0) {
            host = text;
            portText = "8765";
        } else {
            host = text.slice(0, split);
            portText = text.slice(split + 1);
        }
    }
    const port = Number(portText);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
        throw frameError("Gateway address must be host:port", "KITTYLINK_CONFIG");
    if (!allowWildcard && (host === "0.0.0.0" || host === "::"))
        throw frameError("请输入电脑 A 的局域网 IP，不能填写网关监听地址 0.0.0.0", "KITTYLINK_CONFIG");
    return { host, port };
}

function localGatewayEndpoints(port) {
    const seen = new Set();
    const endpoints = [];
    const virtualEndpoints = [];
    for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
        for (const address of addresses || []) {
            if (address.family !== "IPv4" || address.internal || address.address.startsWith("169.254.")) continue;
            // Clash/TUN 常用的 198.18.0.0/15 伪装网段不适合作为局域网网关地址。
            if (/^198\.1[89]\./.test(address.address)) continue;
            const endpoint = `${address.address}:${port}`;
            if (!seen.has(endpoint)) {
                seen.add(endpoint);
                const virtual = /vmware|vmnet|virtualbox|vbox|docker|wsl|hyper-v|vethernet|tailscale|zerotier/i.test(
                    name
                );
                const wireless = /wlan|wi-?fi|wireless|无线/i.test(name);
                const ethernet = /ethernet|以太网/i.test(name);
                const item = { endpoint, rank: wireless ? 0 : ethernet ? 1 : 2 };
                (virtual ? virtualEndpoints : endpoints).push(item);
            }
        }
    }
    return [...endpoints, ...virtualEndpoints].sort((a, b) => a.rank - b.rank).map((entry) => entry.endpoint);
}

function nextEmptySlot(slots = []) {
    const occupied = new Set(slots.filter((slot) => slot.valid !== false).map((slot) => slot.slot));
    for (let slot = 0; slot < 8; slot += 1) {
        if (!occupied.has(slot)) return slot;
    }
    return null;
}

function slotStatusText(slot) {
    if (slot.busy) {
        const waiting = Number(slot.waitingClients || slot.waiting_clients || 0);
        return waiting > 0 ? `忙碌 · ${waiting} 人排队` : "忙碌 · 可点击排队";
    }
    if (slot.online) return "在线";
    return slot.scanVerified === false ? "状态未知" : "离线";
}

class KittyLinkService {
    constructor({
        vscode,
        context,
        probeConnectionService,
        extensionPath,
        post = null,
        onConnectionChanged = null,
        onSlotActivated = null,
        isProbeBusy = null
    }) {
        this.vscode = vscode;
        this.context = context;
        this.probeConnectionService = probeConnectionService;
        this.extensionPath = extensionPath;
        this.post = typeof post === "function" ? post : null;
        this.onConnectionChanged = typeof onConnectionChanged === "function" ? onConnectionChanged : null;
        this.onSlotActivated = typeof onSlotActivated === "function" ? onSlotActivated : null;
        this.isProbeBusy = typeof isProbeBusy === "function" ? isProbeBusy : () => false;
        this.output =
            typeof vscode.window?.createOutputChannel === "function"
                ? vscode.window.createOutputChannel("KittyLink")
                : { append() {}, appendLine() {}, dispose() {} };
        this.gateway = null;
        this.connection = null;
        this.bridge = null;
        this.slot = null;
        this.extraSessions = new Map();
        this.connectingAll = false;
        this.queuedSlot = null;
        this.queuePosition = null;
        this._queueWait = null;
        this.queuePollIntervalMs = 500;
        this.address = "";
        this.connectionMode = "";
        this.slots = [];
        this._dapInFlight = 0;
        this._lastDapAt = 0;
        this.uartSupported = false;
        this.uartStatus = null;
        this._uartSession = new KittyLinkUartSession({
            exchange: (request, timeoutMs) => {
                if (!this.connection || this.slot === null) {
                    return Promise.reject(frameError("KittyLink 尚未连接", "KITTYLINK_DISCONNECTED"));
                }
                if (!this.uartSupported) {
                    return Promise.reject(
                        frameError(
                            "电脑 A 的 KittyLink 网关或发送端固件不支持目标串口；请更新电脑 A 的插件和固件",
                            "KITTYLINK_UART_UNSUPPORTED"
                        )
                    );
                }
                return this.connection.uart(this.slot, request, timeoutMs);
            },
            probeBusy: () => this._uartProbeBusy(),
            getConfig: () => this._uartConfig(),
            getLocalPort: () => this._virtualComPair()?.bridgePort || "",
            onStatus: (status) => {
                this.uartStatus = status;
                this._postStatus();
            },
            log: (line) => this.output.appendLine(line)
        });
        probeConnectionService?.setVirtualProbeProvider?.((request) => this.virtualProbeDescriptor(request));
    }

    get tokenStateKey() {
        return "emberprobe.kittyLink.tokens";
    }

    get fixedPairingCodeStateKey() {
        return "emberprobe.kittyLink.fixedPairingCode";
    }

    _fixedPairingCode() {
        return String(this.context.workspaceState.get(this.fixedPairingCodeStateKey, "") || "").trim();
    }

    _tokens() {
        return { ...(this.context.workspaceState.get(this.tokenStateKey) || {}) };
    }

    async _saveToken(address, token) {
        const tokens = this._tokens();
        if (token) tokens[address] = token;
        else delete tokens[address];
        await this.context.workspaceState.update(this.tokenStateKey, tokens);
    }

    get uartStateKey() {
        return "emberprobe.kittyLink.uart";
    }

    get virtualComStateKey() {
        return "emberprobe.kittyLink.virtualCom";
    }

    _uartConfig() {
        const saved = this.context.workspaceState.get(this.uartStateKey) || {};
        return normalizeUartConfig({
            baud: saved.baud ?? 115200,
            dataBits: saved.dataBits ?? 8,
            parity: saved.parity ?? "none",
            stopBits: saved.stopBits ?? 1
        });
    }

    _virtualComPair() {
        const saved = this.context?.workspaceState?.get?.(this.virtualComStateKey);
        if (!saved || typeof saved !== "object") return null;
        const clientPort = normalizeComPortName(saved.clientPort);
        const bridgePort = normalizeComPortName(saved.bridgePort);
        if (!clientPort || !bridgePort || clientPort === bridgePort) return null;
        return { clientPort, bridgePort };
    }

    _uartProbeBusy() {
        const now = Date.now();
        return this._dapInFlight > 0 || now - this._lastDapAt < 120 || Boolean(this.isProbeBusy?.());
    }

    uartStatusSnapshot() {
        const pair = this._virtualComPair();
        const base = {
            connected: Boolean(this.connection && this.slot !== null),
            slot: this.slot ?? null,
            gateway: this.address || "",
            uartSupported: this.uartSupported === true,
            virtualComInstalled: this._com0comDriverInstalled(),
            virtualComPair: pair,
            externalComPort: pair?.clientPort || "",
            internalBridgePort: pair?.bridgePort || ""
        };
        if (!this._uartSession) {
            return {
                ...base,
                running: false,
                state: "stopped",
                reason: "",
                lastError: "",
                virtualComPort: "",
                serialOpen: false,
                tcpEndpoint: "",
                baud: 115200,
                dataBits: 8,
                parity: "none",
                stopBits: 1,
                rxBuffered: 0,
                txQueued: 0,
                bytesIn: 0,
                bytesOut: 0
            };
        }
        return { ...base, ...this._uartSession.status() };
    }

    async setUartConfig(input = {}) {
        const next = normalizeUartConfig({ ...this._uartConfig(), ...input });
        await this.context.workspaceState.update(this.uartStateKey, next);
        if (this._uartSession.status().running) await this._uartSession.configure();
        this._postStatus();
        return this.uartStatusSnapshot();
    }

    async configureUartInteractive() {
        const current = this._uartConfig();
        const baudPicks = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600].map((baud) => ({
            label: String(baud),
            description: baud === current.baud ? "当前" : "",
            baud
        }));
        const baudPick = await this.vscode.window.showQuickPick(baudPicks, {
            title: "KittyLink 目标串口波特率",
            placeHolder: `当前 ${current.baud}`
        });
        if (!baudPick) return null;
        const custom = await this.vscode.window.showInputBox({
            title: "KittyLink 目标串口参数",
            prompt: `波特率 ${baudPick.baud}，数据位 8，校验位 none/odd/even，停止位 1/2。格式：8-none-1`,
            value: `${current.dataBits}-${current.parity}-${current.stopBits}`,
            validateInput: (value) => {
                const [dataBits, parity, stopBits] = String(value).trim().split("-");
                try {
                    normalizeUartConfig({ baud: baudPick.baud, dataBits, parity, stopBits });
                    return null;
                } catch (error) {
                    return error.message;
                }
            }
        });
        if (custom === undefined) return null;
        const [dataBits, parity, stopBits] = String(custom).trim().split("-");
        const status = await this.setUartConfig({ baud: baudPick.baud, dataBits, parity, stopBits });
        this.vscode.window.showInformationMessage(
            `KittyLink 串口已设为 ${status.baud} ${status.dataBits}-${status.parity}-${status.stopBits}`
        );
        return status;
    }

    async uartRead(params = {}) {
        if (!this._uartSession.status().running && this.connection) await this._uartSession.start();
        const data = await this._uartSession.read({
            maxBytes: params.maxBytes,
            timeoutMs: params.timeoutMs
        });
        const encoding = String(params.encoding || "utf8").toLowerCase();
        const status = this.uartStatusSnapshot();
        const bytes = data.length;
        if (encoding === "hex") {
            return { bytes, data: data.toString("hex"), status };
        }
        if (encoding === "base64") {
            return { bytes, data: data.toString("base64"), status };
        }
        return { bytes, text: data.toString("utf8"), hex: data.toString("hex"), status };
    }

    async uartWrite(params = {}) {
        if (!this._uartSession.status().running && this.connection) await this._uartSession.start();
        const encoding = String(params.encoding || "utf8").toLowerCase();
        let data;
        if (encoding === "hex") {
            const text = String(params.data || "").replace(/\s+/g, "");
            if (!/^(?:[0-9a-fA-F]{2})*$/.test(text)) {
                throw frameError("串口 hex 数据必须是偶数个十六进制字符", "KITTYLINK_UART_CONFIG");
            }
            data = Buffer.from(text, "hex");
        } else if (encoding === "base64") {
            data = Buffer.from(String(params.data || ""), "base64");
        } else {
            data = Buffer.from(String(params.data || ""), "utf8");
        }
        const written = this._uartSession.write(data);
        return { queued: written, status: this.uartStatusSnapshot() };
    }

    async uartClose() {
        await this._uartSession.stop({ sendClose: true }).catch(() => {});
        return this.uartStatusSnapshot();
    }

    _activeSlotEntries() {
        const entries = [];
        if (this.bridge?.boundPort && this.slot !== null) {
            entries.push({
                slot: this.slot,
                bridge: this.bridge,
                address: this.address,
                mode: this.connectionMode
            });
        }
        for (const session of this.extraSessions?.values?.() || []) {
            if (!session.bridge?.boundPort) continue;
            entries.push({
                slot: session.slot,
                bridge: session.bridge,
                address: session.address,
                mode: session.mode
            });
        }
        return entries.sort((left, right) => left.slot - right.slot);
    }

    _virtualSlotFromValue(value) {
        const text = String(value || "").trim();
        const serialMatch = text.match(/^kittylink-slot-(\d+)$/i);
        if (serialMatch) return Number(serialMatch[1]);
        const idMatch = text.match(/^kittylink:[^:]+:(\d+)$/i);
        return idMatch ? Number(idMatch[1]) : null;
    }

    _selectedVirtualSlot() {
        const selection = this.probeConnectionService?.getSuccessfulConnection?.() || null;
        return this._virtualSlotFromValue(selection?.deviceId) ?? this._virtualSlotFromValue(selection?.probeSerial);
    }

    _virtualProbeDescriptorFor(entry) {
        const { slot, bridge, address = this.address } = entry;
        if (!bridge?.boundPort || slot === null) return null;
        const activeBackend = this.probeConnectionService?.getBackendRouter?.()?.activeBackend?.();
        if (activeBackend && !activeBackend.facets?.debug?.usesOpenOcd) return null;
        const endpoint = `127.0.0.1:${bridge.boundPort}`;
        return {
            probe: "cmsis-dap.cfg",
            bridgedTcp: true,
            backendKind: "tcp",
            deviceId: `kittylink-slot-${slot}`,
            cmsisDapTcp: { host: "127.0.0.1", port: bridge.boundPort, minTimeoutMs: 2000 },
            selection: { probe: "script-default", transport: "script-default" },
            selectionIdentity: {
                kind: "tcp",
                endpoint,
                profile: `kittylink:${address}:${slot}`,
                anonymous: false
            },
            inventory: { available: true, devices: [] }
        };
    }

    virtualProbeDescriptor(request = {}) {
        const entries = this._activeSlotEntries();
        if (!entries.length) return null;
        const selection =
            request?.successfulConnection || this.probeConnectionService?.getSuccessfulConnection?.() || null;
        const requestedSlot =
            this._virtualSlotFromValue(request?.probeSerial) ??
            this._virtualSlotFromValue(request?.deviceId) ??
            this._virtualSlotFromValue(selection?.deviceId) ??
            this._virtualSlotFromValue(selection?.probeSerial);
        const entry =
            (requestedSlot === null ? null : entries.find((item) => item.slot === requestedSlot)) ||
            entries.find((item) => item.slot === this.slot);
        return entry ? this._virtualProbeDescriptorFor(entry) : null;
    }

    _virtualProbeCardFor(entry, selectedSlot) {
        const descriptor = this._virtualProbeDescriptorFor(entry);
        if (!descriptor) return null;
        const { slot: slotNumber, address = this.address, mode = this.connectionMode } = entry;
        const endpoint = `${descriptor.cmsisDapTcp.host}:${descriptor.cmsisDapTcp.port}`;
        const slot = this.slots?.find?.((candidate) => candidate.slot === slotNumber);
        const slotLabel = `槽位 ${slotNumber}${slot?.alias ? `（${slot.alias}）` : ""}`;
        const local = mode === "local";
        const serial = `kittylink-slot-${slotNumber}`;
        return {
            id: `kittylink:${address}:${slotNumber}`,
            backendId: "openocd",
            family: "cmsis-dap",
            name: "KittyLink Virtual CMSIS-DAP",
            title: `KittyLink · ${slotLabel}`,
            detail: local ? "本机发送端直连" : `远程 ${address}`,
            tooltip: `KittyLink ${address} · ${slotLabel}\nCMSIS-DAP TCP ${endpoint}`,
            serial,
            trustedSerial: serial,
            defaultConfig: "cmsis-dap.cfg",
            matchesDebugger: true,
            selected: selectedSlot === slotNumber,
            selectable: true,
            icon: "wireless"
        };
    }

    virtualProbeCards() {
        const entries = this._activeSlotEntries();
        const selectedSlot = this._selectedVirtualSlot() ?? this.slot;
        return entries.map((entry) => this._virtualProbeCardFor(entry, selectedSlot)).filter(Boolean);
    }

    virtualProbeCard() {
        return this.virtualProbeCards().find((card) => card.selected) || this.virtualProbeCards()[0] || null;
    }

    virtualProbeIdForSlot(slotNumber) {
        const entry = this._activeSlotEntries().find((item) => item.slot === slotNumber);
        if (!entry) return "";
        return `kittylink:${entry.address || this.address}:${entry.slot}`;
    }

    getSlotBinding(slotNumber) {
        if (!Number.isInteger(slotNumber)) return null;
        const bindings = readSlotBindings(this.vscode);
        const slotInfo = this.slots.find((candidate) => candidate.slot === slotNumber);
        return resolveSlotBinding(bindings, { slot: slotNumber, alias: slotInfo?.alias || "" });
    }

    activeSlotBinding() {
        const selectedSlot = this._selectedVirtualSlot();
        const targetSlot = Number.isInteger(selectedSlot) ? selectedSlot : this.slot;
        return this.getSlotBinding(targetSlot);
    }

    activeFlashTarget() {
        const entries = this._activeSlotEntries();
        if (!entries.length) return null;
        const selectedSlot = this._selectedVirtualSlot();
        const entry =
            (selectedSlot === null ? null : entries.find((item) => item.slot === selectedSlot)) ||
            entries.find((item) => item.slot === this.slot);
        if (!entry) return null;
        const connection =
            entry.slot === this.slot
                ? this.connection
                : this.extraSessions?.get?.(entry.slot)?.connection || this.connection;
        if (!connection || connection._closed) return null;
        const slotInfo = this.slots.find((item) => item.slot === entry.slot) || null;
        return {
            connection,
            slot: entry.slot,
            alias: slotInfo?.alias || "",
            binding: this.getSlotBinding(entry.slot),
            connectionDescriptor: this._virtualProbeDescriptorFor(entry)
        };
    }

    async applyBindingForSlot(slotNumber) {
        if (!Number.isInteger(slotNumber)) return null;
        const binding = this.getSlotBinding(slotNumber);
        if (!binding || !this.onSlotActivated) return null;
        const slotInfo = this.slots.find((candidate) => candidate.slot === slotNumber);
        try {
            return await this.onSlotActivated({ slot: slotNumber, alias: slotInfo?.alias || "", binding });
        } catch (error) {
            this.output.appendLine(`KittyLink slot binding apply failed (slot ${slotNumber}): ${error.message}`);
            return null;
        }
    }

    _bindingSummary(binding) {
        if (!binding) return null;
        return {
            key: binding.key,
            label: binding.label,
            elf: binding.elf,
            mcu: binding.mcu,
            expectedChip: binding.expectedChip,
            hasBuild: Boolean(binding.buildCommand || binding.cmakePreset)
        };
    }

    status() {
        let gatewayAddresses = [];
        if (this.gateway?.info?.endpoint) {
            try {
                const parsed = parseGatewayAddress(this.gateway.info.endpoint, { allowWildcard: true });
                gatewayAddresses = localGatewayEndpoints(parsed.port);
            } catch {
                gatewayAddresses = [];
            }
        }
        let backend = null;
        try {
            backend = this.probeConnectionService?.getBackendRouter?.()?.activeBackend?.() || null;
        } catch {
            backend = null;
        }
        const bindings = readSlotBindings(this.vscode);
        const resolveFor = (slotObj) =>
            this._bindingSummary(resolveSlotBinding(bindings, { slot: slotObj.slot, alias: slotObj.alias || "" }));
        const activeBinding = this._bindingSummary(this.activeSlotBinding());
        return {
            gatewayRunning: Boolean(this.gateway && this.gateway.exitCode === null),
            gateway: this.gateway ? { ...this.gateway.info } : null,
            gatewayAddresses,
            fixedPairingCode: this._fixedPairingCode(),
            connected: Boolean(this.connection && this.bridge && this.slot !== null),
            queued: Boolean(this.connection && Number.isInteger(this.queuedSlot)),
            queuedSlot: Number.isInteger(this.queuedSlot) ? this.queuedSlot : null,
            queuePosition: this.queuePosition,
            connectionMode: this.connectionMode,
            localMode: this.connectionMode === "local",
            address: this.address,
            slot: this.slot,
            activeBinding,
            activeSlots: this._activeSlotEntries().map((entry) => {
                const alias = this.slots.find((slot) => slot.slot === entry.slot)?.alias || "";
                return {
                    slot: entry.slot,
                    bridgePort: entry.bridge.boundPort,
                    alias,
                    binding: resolveFor({ slot: entry.slot, alias }),
                    primary: entry.slot === this.slot,
                    bridgeError: entry.bridge.lastError?.message || ""
                };
            }),
            connectingAll: this.connectingAll,
            bridgeError:
                this.bridge?.lastError?.message ||
                [...(this.extraSessions?.values?.() || [])].find((session) => session.bridge?.lastError)?.bridge
                    ?.lastError?.message ||
                "",
            bridgePort: this.bridge?.boundPort || 0,
            backendId: backend?.id || "",
            backendDisplayName: backend?.displayName || backend?.id || "",
            openOcdReady: !backend || backend.facets?.debug?.usesOpenOcd === true,
            uart: this.uartStatusSnapshot(),
            slots: this.slots.map((slot) => ({ ...slot, binding: resolveFor(slot) }))
        };
    }

    _postStatus() {
        this.post?.({ type: "kittyLinkStatus", ...this.status() });
    }

    _setSlots(slots) {
        this.slots = Array.isArray(slots)
            ? slots.map((slot) => ({
                  ...slot,
                  scanVerified: slot.scanVerified ?? slot.scan_verified,
                  waitingClients: Number(slot.waitingClients ?? slot.waiting_clients ?? 0)
              }))
            : [];
        this._postStatus();
    }

    async setFixedPairingCode(value) {
        const code = String(value || "").trim();
        if (code && !/^\d{6}$/.test(code)) {
            throw frameError("固定配对码必须是六位数字", "KITTYLINK_CONFIG");
        }
        await this.context.workspaceState.update(this.fixedPairingCodeStateKey, code);
        this._postStatus();
        if (this._gatewayRunning()) {
            const restart = await this.vscode.window.showInformationMessage(
                code
                    ? "固定配对码已保存。是否立即重启 KittyLink 网关使其生效？"
                    : "已恢复随机一次性配对码。是否立即重启 KittyLink 网关？",
                "立即重启",
                "稍后"
            );
            if (restart === "立即重启") {
                await this.stopGateway();
                const serial = String(
                    this.context.workspaceState.get("emberprobe.kittyLink.gatewaySerial", "") || ""
                ).trim();
                await this.startGateway({ serial: serial || undefined });
            }
        } else {
            this.vscode.window.showInformationMessage(
                code ? "固定配对码已保存；重启 KittyLink 网关后生效" : "已恢复随机一次性配对码；重启网关后生效"
            );
        }
        return code;
    }

    async setFixedPairingCodeInteractive() {
        const input = await this.vscode.window.showInputBox({
            title: "KittyLink 固定配对码",
            prompt: "输入六位数字；留空恢复随机一次性配对码。重启网关后生效",
            value: this._fixedPairingCode(),
            password: true,
            validateInput: (value) => !value.trim() || /^\d{6}$/.test(value.trim()) || "请输入六位数字"
        });
        if (input === undefined) return null;
        return this.setFixedPairingCode(input);
    }

    async revokeTrustedClientsInteractive() {
        const confirmed = await this.vscode.window.showWarningMessage(
            "清除所有已授权电脑后，现有远程连接和持久令牌都会失效，需要重新输入配对码。",
            { modal: true },
            "清除授权"
        );
        if (confirmed !== "清除授权") return false;
        return this.revokeTrustedClients();
    }

    async revokeTrustedClients() {
        await this.disconnect({ quiet: true });
        await this.stopGateway();
        const executable = this._resolveGatewayExecutable();
        const statePath = this._gatewayStatePath();
        const args = [];
        if (statePath) args.push("--state", statePath);
        args.push("--revoke-all");
        await new Promise((resolve, reject) => {
            const child = spawn(executable, args, {
                windowsHide: true,
                shell: false,
                stdio: ["ignore", "pipe", "pipe"]
            });
            let output = "";
            child.stdout.on("data", (chunk) => (output += chunk.toString("utf8")));
            child.stderr.on("data", (chunk) => (output += chunk.toString("utf8")));
            child.once("error", reject);
            child.once("exit", (code) => {
                if (code === 0) {
                    this.output.append(output);
                    resolve(undefined);
                } else reject(new Error(output.trim() || `kittylink-gateway exited with code ${code}`));
            });
        });
        this._postStatus();
        this.vscode.window.showInformationMessage("已清除所有 KittyLink 持久令牌；请重新启动网关。");
        return true;
    }

    _gatewayStatePath() {
        return this.context.globalStorageUri?.fsPath
            ? path.join(this.context.globalStorageUri.fsPath, "kittylink-gateway-state.json")
            : undefined;
    }

    async startGatewayInteractive() {
        if (this.gateway && this.gateway.exitCode === null) {
            const status = this.gateway.info;
            this.vscode.window.showInformationMessage(
                `KittyLink 主机网关已运行：${status.endpoint || "0.0.0.0:8765"}，配对码 ${status.pairingCode || "见输出面板"}`
            );
            return status;
        }
        const configuredSerial = this.context.workspaceState.get("emberprobe.kittyLink.gatewaySerial", "");
        const serial = await this.vscode.window.showInputBox({
            title: "KittyLink 主机发送端序列号",
            prompt: "留空自动选择唯一连接到电脑 A 的发送端；连接多块探针时填写 USB 序列号",
            value: configuredSerial || ""
        });
        if (serial === undefined) return null;
        await this.context.workspaceState.update("emberprobe.kittyLink.gatewaySerial", serial.trim());
        return this.startGateway({ serial: serial.trim() || undefined });
    }

    /** @param {{ serial?: string, listen?: string }} [options] */
    async startGateway({ serial, listen } = {}) {
        if (this.gateway && this.gateway.exitCode === null) return this.gateway.info;
        const executable = this._resolveGatewayExecutable();
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const endpoint = listen || config.get("kittyLink.listen", "0.0.0.0:8765");
        const args = ["--listen", String(endpoint)];
        if (serial) args.push("--serial", serial);
        const fixedPairingCode = this._fixedPairingCode();
        if (fixedPairingCode) args.push("--fixed-pair-code", fixedPairingCode);
        const statePath = this._gatewayStatePath();
        if (statePath) args.push("--state", statePath);
        this.output.appendLine(`Starting ${executable} ${args.join(" ")}`);
        return new Promise((resolve, reject) => {
            const child = spawn(executable, args, {
                windowsHide: true,
                shell: false,
                stdio: ["ignore", "pipe", "pipe"]
            });
            const info = {
                executable,
                endpoint: String(endpoint),
                pairingCode: "",
                serial: serial || "",
                exitCode: null
            };
            this.gateway = { child, info, exitCode: null };
            let settled = false;
            let stdout = "";
            const finish = (error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (error) reject(error);
                else resolve(info);
            };
            const consume = (chunk) => {
                const text = chunk.toString("utf8");
                stdout = (stdout + text).slice(-8000);
                this.output.append(text);
                const matches = [
                    ...stdout.matchAll(/(?:Pairing code \((?:one use|fixed)\):|next one-time pairing code:)\s*(\d{6})/g)
                ];
                if (matches.length) {
                    info.pairingCode = matches[matches.length - 1][1];
                    this._postStatus();
                    finish();
                }
            };
            child.stdout.on("data", consume);
            child.stderr.on("data", consume);
            child.once("error", (error) => finish(error));
            child.once("exit", (code) => {
                if (this.gateway?.child === child) this.gateway.exitCode = code;
                this.output.appendLine(`Gateway exited with code ${code}`);
                this._postStatus();
                if (!settled) finish(new Error(`KittyLink gateway exited before startup (code ${code})`));
            });
            const timer = setTimeout(() => {
                const matches = [
                    ...stdout.matchAll(/(?:Pairing code \((?:one use|fixed)\):|next one-time pairing code:)\s*(\d{6})/g)
                ];
                if (matches.length) info.pairingCode = matches[matches.length - 1][1];
                finish();
            }, 3000);
            timer.unref?.();
        }).then(async (info) => {
            this._postStatus();
            await this.refreshSlots({ quiet: true });
            this.onConnectionChanged?.();
            const currentCode = this.gateway?.info?.pairingCode || info.pairingCode;
            const parsedEndpoint = parseGatewayAddress(info.endpoint, { allowWildcard: true });
            const endpoints = localGatewayEndpoints(parsedEndpoint.port);
            const lanText = endpoints.length ? `；电脑 B/C 填写 ${endpoints.join(" 或 ")}` : "";
            this.vscode.window.showInformationMessage(
                `KittyLink 主机网关已启动：${info.endpoint}，配对码 ${currentCode || "见 KittyLink 输出"}${lanText}`
            );
            return info;
        });
    }

    _gatewayRunning() {
        return Boolean(this.gateway && this.gateway.exitCode === null);
    }

    _localGatewayAddress() {
        const endpoint = String(this.gateway?.info?.endpoint || "0.0.0.0:8765");
        const parsed = parseGatewayAddress(endpoint, { allowWildcard: true });
        const host = parsed.host === "0.0.0.0" || parsed.host === "::" ? "127.0.0.1" : parsed.host;
        return host.includes(":") ? `[${host}]:${parsed.port}` : `${host}:${parsed.port}`;
    }

    async _connectLocalAdmin({ start = true, promptPairing = true } = {}) {
        if (!this.gateway || this.gateway.exitCode !== null) {
            if (!start) return null;
            const info = await this.startGatewayInteractive();
            if (!info) return null;
        }
        const address = this._localGatewayAddress();
        const parsed = parseGatewayAddress(address);
        const token = this._tokens()[address] || "";
        let connection = await KittyLinkConnection.connect(parsed.host, parsed.port);
        let hello;
        try {
            hello = await connection.hello({ token });
        } catch (error) {
            if (error.code !== "KITTYLINK_AUTH") {
                connection.close();
                throw error;
            }
            connection.close();
            let pairingCode = String(this.gateway?.info?.pairingCode || "").trim();
            if (!/^\d{6}$/.test(pairingCode)) {
                if (!promptPairing) return null;
                pairingCode = await this.vscode.window.showInputBox({
                    title: "KittyLink 本机网关配对码",
                    prompt: "输入 KittyLink 输出面板里的最新六位配对码",
                    password: true,
                    validateInput: (value) => /^\d{6}$/.test(value.trim()) || "请输入六位数字配对码"
                });
                if (pairingCode === undefined) return null;
            }
            connection = await KittyLinkConnection.connect(parsed.host, parsed.port);
            try {
                hello = await connection.hello({ pairingCode: pairingCode.trim() });
            } catch (retryError) {
                connection.close();
                throw retryError;
            }
        }
        if (hello.token) await this._saveToken(address, hello.token);
        return { connection, address, hello };
    }

    async refreshSlots({ quiet = false } = {}) {
        let connection = this.connection;
        let owned = false;
        try {
            if (!connection && this.gateway?.exitCode === null) {
                const admin = await this._connectLocalAdmin({ start: false, promptPairing: false });
                if (admin) {
                    connection = admin.connection;
                    owned = true;
                    if (Array.isArray(admin.hello?.slots)) {
                        this._setSlots(admin.hello.slots);
                        return this.slots;
                    }
                }
            }
            if (!connection) {
                const address = this.context.workspaceState.get("emberprobe.kittyLink.lastAddress", "");
                const token = address ? this._tokens()[address] : "";
                if (!address || !token) return this.slots;
                const parsed = parseGatewayAddress(address);
                connection = await KittyLinkConnection.connect(parsed.host, parsed.port);
                owned = true;
                let hello;
                try {
                    hello = await connection.hello({ token });
                } catch (error) {
                    if (error.code === "KITTYLINK_AUTH") return this.slots;
                    throw error;
                }
                if (Array.isArray(hello?.slots)) {
                    this._setSlots(hello.slots);
                    return this.slots;
                }
            }
            const slots = await connection.slots();
            this._setSlots(slots);
            return slots;
        } catch (error) {
            if (!quiet) this.output.appendLine(`Refresh slots failed: ${error.message}`);
            return this.slots;
        } finally {
            if (owned) connection?.close();
        }
    }

    async addReceiverInteractive() {
        const admin = await this._connectLocalAdmin();
        if (!admin) return null;
        const { connection } = admin;
        try {
            const slots = await connection.slots();
            const empty = nextEmptySlot(slots);
            const bySlot = new Map(slots.map((slot) => [slot.slot, slot]));
            const picks = [];
            if (empty !== null) {
                picks.push({
                    label: `下一个空槽（槽位 ${empty}）`,
                    description: "自动使用编号最小的空槽",
                    slot: empty,
                    alias: ""
                });
            }
            for (const [slot, alias] of [
                [0, "A"],
                [1, "B"],
                [2, "C"]
            ]) {
                const current = bySlot.get(slot);
                picks.push({
                    label: `${alias} · 槽位 ${slot}`,
                    description: current
                        ? `将覆盖现有配对：${current.alias || `接收端 ${slot}`} · ${slotStatusText(current)}`
                        : "空槽",
                    slot,
                    alias,
                    occupied: Boolean(current)
                });
            }
            const picked = await this.vscode.window.showQuickPick(picks, {
                title: "添加 KittyLink 接收端",
                placeHolder: "选择 A/B/C，或直接使用下一个空槽"
            });
            if (!picked) return null;
            if (picked.occupied) {
                const confirmed = await this.vscode.window.showWarningMessage(
                    `槽位 ${picked.slot} 已经配对一个接收端，继续会覆盖它。`,
                    { modal: true },
                    "覆盖配对"
                );
                if (confirmed !== "覆盖配对") return null;
            }
            await connection.manage({ action: "pair", slot: picked.slot, alias: "" });
            this.output.appendLine(`Pairing started on transmitter slot ${picked.slot}`);
            this.vscode.window.showInformationMessage(
                `发送端已在槽位 ${picked.slot} 等待配对。请在 10 秒内短按目标接收端 K-B 后松手。`
            );

            const deadline = Date.now() + 15000;
            let paired = null;
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 500));
                let current;
                try {
                    current = (await connection.slots()).find((slot) => slot.slot === picked.slot);
                } catch (error) {
                    this.output.appendLine(`Pairing status poll: ${error.message}`);
                    continue;
                }
                if (current?.valid) paired = current;
                if (current?.valid && current.online) {
                    paired = current;
                    break;
                }
            }
            if (!paired?.valid) {
                this.vscode.window.showWarningMessage(
                    `槽位 ${picked.slot} 超时未完成配对。确认接收端已烧录 Radio 固件、供电正常，并在提示后短按 K-B。`
                );
                return null;
            }
            if (picked.alias) {
                await connection.manage({ action: "alias", slot: picked.slot, alias: picked.alias });
                paired = { ...paired, alias: picked.alias };
            }
            const state = slotStatusText(paired);
            const rssi = paired.rssi === undefined ? "" : `，RSSI ${paired.rssi} dBm`;
            this.vscode.window.showInformationMessage(
                `接收端已添加到槽位 ${picked.slot}（${paired.alias || `接收端 ${picked.slot}`}），${state}${rssi}`
            );
            this._setSlots(await connection.slots().catch(() => this.slots));
            return paired;
        } finally {
            connection.close();
        }
    }

    async renameReceiverInteractive() {
        const admin = await this._connectLocalAdmin();
        if (!admin) return null;
        const { connection } = admin;
        try {
            const slots = await connection.slots();
            if (!slots.length) {
                this.vscode.window.showWarningMessage("发送端还没有已配对的接收端");
                return null;
            }
            const picked = await this.vscode.window.showQuickPick(
                slots.map((slot) => ({
                    label: `槽位 ${slot.slot} · ${slot.alias || `接收端 ${slot.slot}`}`,
                    description: slotStatusText(slot),
                    slot
                })),
                { title: "重命名 KittyLink 接收端" }
            );
            if (!picked) return null;
            const alias = await this.vscode.window.showInputBox({
                title: "接收端名称",
                prompt: "例如 A、B、电机板；留空恢复默认名称（最多 16 字节）",
                value: picked.slot.alias || "",
                validateInput: (value) => Buffer.byteLength(value.trim(), "utf8") <= 16 || "名称不能超过 16 字节"
            });
            if (alias === undefined) return null;
            await connection.manage({ action: "alias", slot: picked.slot.slot, alias: alias.trim() });
            this.vscode.window.showInformationMessage(
                `槽位 ${picked.slot.slot} 已命名为 ${alias.trim() || `接收端 ${picked.slot.slot}`}`
            );
            this._setSlots(await connection.slots().catch(() => this.slots));
            return alias.trim();
        } finally {
            connection.close();
        }
    }

    async clearReceiverInteractive() {
        const admin = await this._connectLocalAdmin();
        if (!admin) return null;
        const { connection } = admin;
        try {
            const slots = await connection.slots();
            if (!slots.length) {
                this.vscode.window.showWarningMessage("发送端还没有已配对的接收端");
                return null;
            }
            const picked = await this.vscode.window.showQuickPick(
                slots.map((slot) => ({
                    label: `槽位 ${slot.slot} · ${slot.alias || `接收端 ${slot.slot}`}`,
                    description: slotStatusText(slot),
                    slot
                })),
                { title: "清除 KittyLink 接收端配对" }
            );
            if (!picked) return null;
            const confirmed = await this.vscode.window.showWarningMessage(
                `确定清除槽位 ${picked.slot.slot} 的配对吗？`,
                { modal: true },
                "清除"
            );
            if (confirmed !== "清除") return null;
            await connection.manage({ action: "clear", slot: picked.slot.slot, alias: "" });
            this.vscode.window.showInformationMessage(
                `槽位 ${picked.slot.slot} 的发送端配对记录已清除；接收端若需重新配对，请按住其 K-B 约 6 秒后松开。`
            );
            this._setSlots(await connection.slots().catch(() => this.slots));
            return picked.slot.slot;
        } finally {
            connection.close();
        }
    }

    _createDapBridge(connection, fallbackSlot = null, { fixedSlot = false } = {}) {
        const currentSlot = () => (fixedSlot ? fallbackSlot : this.slot === null ? fallbackSlot : this.slot);
        return new CmsisDapTcpBridge({
            transport: {
                packetSize: KITTYLINK_MAX_DAP_PACKET,
                packetCount: 4,
                dapExchange: async (request) => {
                    const slot = currentSlot();
                    if (slot === null) throw frameError("KittyLink 槽位已断开", "KITTYLINK_DISCONNECTED");
                    this._dapInFlight += 1;
                    this._lastDapAt = Date.now();
                    try {
                        return await connection.dap(slot, request);
                    } finally {
                        this._dapInFlight = Math.max(0, this._dapInFlight - 1);
                        this._lastDapAt = Date.now();
                    }
                },
                transferAbort: async () => {
                    const slot = currentSlot();
                    this._lastDapAt = Date.now();
                    if (slot !== null) await connection.dap(slot, Buffer.from([0x07])).catch(() => {});
                }
            },
            maxPacketCount: 4,
            negotiatedLimit: 4,
            maxPacketSize: KITTYLINK_MAX_DAP_PACKET,
            pipelineReady: async () => 4,
            onError: (error) => this.output.appendLine(`Bridge error: ${error.message}`)
        });
    }

    _cancelQueueWait() {
        if (this._queueWait) this._queueWait.cancelled = true;
        this._queueWait = null;
        this.queuedSlot = null;
        this.queuePosition = null;
    }

    _enterQueue(connection, slotNumber, lease, { address, mode, uartSupported, slots }) {
        this._cancelQueueWait();
        const state = { connection, slot: slotNumber, cancelled: false };
        this.connection = connection;
        this.bridge = null;
        this.slot = null;
        this.address = address;
        this.connectionMode = mode;
        this.uartSupported = uartSupported;
        this.queuedSlot = slotNumber;
        this.queuePosition = Number(lease.queue_position || 1);
        this._queueWait = state;
        this._setSlots(slots.map((slot) => ({ ...slot })));
        this.onConnectionChanged?.();
        this._postStatus();
        void this._runQueueWait(state);
        return { queued: true, slot: slotNumber, queuePosition: this.queuePosition };
    }

    async _runQueueWait(state) {
        while (
            !state.cancelled &&
            this._queueWait === state &&
            this.connection === state.connection &&
            this.queuedSlot === state.slot
        ) {
            await new Promise((resolve) => setTimeout(resolve, Math.max(1, this.queuePollIntervalMs || 500)));
            if (state.cancelled || this._queueWait !== state) return;
            let lease;
            try {
                lease = await state.connection.lease(state.slot, { wait: true });
            } catch (error) {
                if (state.cancelled || this._queueWait !== state) return;
                this._failQueueWait(state, error);
                return;
            }
            if (state.cancelled || this._queueWait !== state) return;
            if (!lease.waiting) {
                await this._activateQueuedSlot(state);
                return;
            }
            this.queuePosition = Number(lease.queue_position || this.queuePosition || 1);
            this._postStatus();
        }
    }

    async _activateQueuedSlot(state) {
        let bridge;
        try {
            bridge = this._createDapBridge(state.connection, state.slot);
            await bridge.start();
        } catch (error) {
            await state.connection.release(state.slot).catch(() => {});
            this._failQueueWait(state, error);
            return;
        }
        if (state.cancelled || this._queueWait !== state) {
            await bridge.stop().catch(() => {});
            await state.connection.release(state.slot).catch(() => {});
            return;
        }
        this.bridge = bridge;
        this.slot = state.slot;
        this._cancelQueueWait();
        this._uartSession.reset();
        await this._uartSession.start().catch((error) => {
            this.output.appendLine(`KittyLink UART start failed: ${error.message}`);
        });
        this._setSlots(
            this.slots.map((slot) =>
                slot.slot === state.slot
                    ? {
                          ...slot,
                          busy: true,
                          waitingClients: Math.max(0, Number(slot.waitingClients || 0) - 1)
                      }
                    : slot
            )
        );
        await this.applyBindingForSlot(state.slot);
        this.onConnectionChanged?.();
        const alias = this.slots.find((slot) => slot.slot === state.slot)?.alias;
        if (this.status().openOcdReady === false) {
            this.vscode.window.showWarningMessage(
                `KittyLink 虚拟探针只支持 OpenOCD；当前硬件后端是 ${this.status().backendDisplayName}。请在“MCU 配置 → 硬件后端”切换为 OpenOCD。`
            );
        }
        this.vscode.window.showInformationMessage(
            `KittyLink 已轮到槽位 ${state.slot}（${alias || "未命名"}）；本机 CMSIS-DAP TCP 端口 ${bridge.boundPort}`
        );
        this._postStatus();
    }

    _failQueueWait(state, error) {
        if (state.cancelled || this._queueWait !== state) return;
        state.cancelled = true;
        this._queueWait = null;
        this.queuedSlot = null;
        this.queuePosition = null;
        this.connection = null;
        this.bridge = null;
        this.slot = null;
        this.address = "";
        this.connectionMode = "";
        this.uartSupported = false;
        state.connection.close();
        const message = error?.message || String(error);
        this.output.appendLine(`KittyLink queue wait failed: ${message}`);
        this.post?.({ type: "kittyLinkError", message });
        this._postStatus();
        this.onConnectionChanged?.();
    }

    _ownsSlot(slotNumber) {
        return this.slot === slotNumber || this.extraSessions?.has?.(slotNumber) === true;
    }

    async _openStoredGatewayConnection() {
        if (this.connectionMode === "local") {
            const admin = await this._connectLocalAdmin({ start: false, promptPairing: false });
            if (!admin) throw frameError("电脑 A 的本机 KittyLink 网关未运行", "KITTYLINK_DISCONNECTED");
            return {
                connection: admin.connection,
                address: admin.address,
                hello: admin.hello,
                mode: "local"
            };
        }
        const parsed = parseGatewayAddress(this.address);
        const connection = await KittyLinkConnection.connect(parsed.host, parsed.port);
        let hello;
        try {
            hello = await connection.hello({ token: this._tokens()[this.address] || "" });
        } catch (error) {
            connection.close();
            throw frameError(
                `无法使用已保存令牌打开槽位连接，请先重新登录 ${this.address}`,
                error.code || "KITTYLINK_AUTH"
            );
        }
        if (hello?.token) await this._saveToken(this.address, hello.token);
        return { connection, address: this.address, hello, mode: "remote" };
    }

    async _connectExtraSlot(slotNumber) {
        const opened = await this._openStoredGatewayConnection();
        const { connection, address, mode } = opened;
        let bridge;
        try {
            const lease = await connection.lease(slotNumber, { wait: false });
            if (lease.waiting) throw frameError(`槽位 ${slotNumber} 正在等待其他电脑让出`, "KITTYLINK_BUSY");
            bridge = this._createDapBridge(connection, slotNumber, { fixedSlot: true });
            await bridge.start();
        } catch (error) {
            await connection.release(slotNumber).catch(() => {});
            if (bridge) await bridge.stop().catch(() => {});
            connection.close();
            throw error;
        }
        const session = {
            slot: slotNumber,
            connection,
            bridge,
            address,
            mode
        };
        this.extraSessions ||= new Map();
        this.extraSessions.set(slotNumber, session);
        return session;
    }

    async connectAllOnlineInteractive() {
        if (this.connectingAll) return this._activeSlotEntries().map((entry) => entry.slot);
        if (!this.connection || this.slot === null) {
            await this.refreshSlots({ quiet: true });
            const first = this.slots.find(
                (slot) => slot.online === true && slot.scanVerified !== false && slot.busy !== true
            );
            if (!first) throw frameError("没有可连接的在线空闲接收端", "KITTYLINK_NOT_FOUND");
            await this.connectInteractive({ slot: first.slot });
            if (!this.connection || this.slot === null) {
                throw frameError("首个接收端尚未建立活动连接", "KITTYLINK_DISCONNECTED");
            }
        }
        await this.refreshSlots({ quiet: true });
        const candidates = this.slots.filter(
            (slot) =>
                slot.online === true && slot.scanVerified !== false && slot.busy !== true && !this._ownsSlot(slot.slot)
        );
        if (!candidates.length) {
            this.vscode.window.showInformationMessage("没有其他可同时连接的在线接收端");
            return this._activeSlotEntries().map((entry) => entry.slot);
        }
        this.connectingAll = true;
        this._postStatus();
        const added = [];
        const skipped = [];
        try {
            for (const slot of candidates) {
                try {
                    await this._connectExtraSlot(slot.slot);
                    added.push(slot.slot);
                } catch (error) {
                    skipped.push(slot.slot);
                    this.output.appendLine(`KittyLink extra slot ${slot.slot} failed: ${error.message}`);
                }
            }
        } finally {
            this.connectingAll = false;
        }
        const active = new Set(this._activeSlotEntries().map((entry) => entry.slot));
        this._setSlots(this.slots.map((slot) => (active.has(slot.slot) ? { ...slot, busy: true } : slot)));
        this.onConnectionChanged?.();
        if (added.length) {
            this.vscode.window.showInformationMessage(
                `KittyLink 已同时连接槽位 ${[...active].sort((a, b) => a - b).join("、")}`
            );
        }
        if (skipped.length) {
            this.vscode.window.showWarningMessage(
                `槽位 ${skipped.join("、")} 暂时无法同时连接，可能被其他电脑占用或已离线`
            );
        }
        return [...active].sort((left, right) => left - right);
    }

    async disconnectSlot(slotNumber) {
        const extra = this.extraSessions?.get?.(slotNumber);
        if (!extra) {
            if (this.slot === slotNumber || this.queuedSlot === slotNumber) {
                await this.disconnect();
                return true;
            }
            return false;
        }
        this.extraSessions.delete(slotNumber);
        await extra.bridge.stop().catch(() => {});
        await extra.connection.release(slotNumber).catch(() => {});
        extra.connection.close();
        this._setSlots(this.slots.map((slot) => (slot.slot === slotNumber ? { ...slot, busy: false } : slot)));
        this.onConnectionChanged?.();
        this.vscode.window.showInformationMessage(`KittyLink 已让出附加槽位 ${slotNumber}`);
        return true;
    }

    async _reuseConnectionForSlot(slotNumber) {
        if (!this.connection) return null;
        if (Number.isInteger(this.queuedSlot)) {
            if (this.queuedSlot === slotNumber) {
                return { queued: true, slot: this.queuedSlot, queuePosition: this.queuePosition };
            }
            throw frameError(`正在排队槽位 ${this.queuedSlot}，请先取消排队再选择其他槽位`, "KITTYLINK_QUEUED");
        }
        if (this.slot === null) return null;
        if (this.slot === slotNumber) return this.virtualProbeDescriptor();
        if (this.isProbeBusy?.()) {
            throw frameError("请先停止当前调试、烧录、采样或其他探针操作，再切换槽位", "KITTYLINK_BUSY");
        }
        let slot = this.slots.find((entry) => entry.slot === slotNumber);
        if (!slot) {
            const slots = await this.connection.slots();
            this._setSlots(slots);
            slot = slots.find((entry) => entry.slot === slotNumber);
        }
        if (!slot) throw frameError(`槽位 ${slotNumber} 不存在`);
        if (slot.busy) throw frameError(`槽位 ${slotNumber} 正被其他电脑使用`, "KITTYLINK_BUSY");
        if (slot.scanVerified !== false && !slot.online) throw frameError(`槽位 ${slotNumber} 当前离线`);
        const oldSlot = this.slot;
        await this._uartSession.stop({ sendClose: true }).catch(() => {});
        try {
            await this.connection.release(oldSlot);
        } catch (error) {
            await this._uartSession.start().catch(() => {});
            throw error;
        }
        try {
            await this.connection.lease(slotNumber);
        } catch (error) {
            await this.connection.lease(oldSlot).catch(() => {});
            await this._uartSession.start().catch(() => {});
            throw error;
        }
        this.slot = slotNumber;
        this._uartSession.reset();
        await this._uartSession.start().catch((error) => {
            this.output.appendLine(`KittyLink UART restart failed: ${error.message}`);
        });
        this._setSlots(
            this.slots.map((entry) =>
                entry.slot === oldSlot
                    ? { ...entry, busy: false }
                    : entry.slot === slotNumber
                      ? { ...entry, busy: true }
                      : entry
            )
        );
        this.onConnectionChanged?.();
        this._postStatus();
        return this.virtualProbeDescriptor();
    }

    async connectInteractive(options = {}) {
        const directSlot = Number.isInteger(options.slot) ? options.slot : null;
        const authenticateOnly = options.authenticateOnly === true;
        const localRequested = options.remote !== true && !options.address && this._gatewayRunning();
        let connection;
        let address;
        let hello;
        if (localRequested && directSlot !== null && this.connection && this.connectionMode === "local") {
            return this._reuseConnectionForSlot(directSlot);
        }
        if (localRequested) {
            const admin = await this._connectLocalAdmin({ start: false, promptPairing: true });
            if (!admin) return null;
            ({ connection, address, hello } = admin);
        } else {
            const last = this.context.workspaceState.get("emberprobe.kittyLink.lastAddress", "");
            const defaultAddress =
                options.address || last || (this._gatewayRunning() ? this._localGatewayAddress() : "");
            if (
                directSlot !== null &&
                this.connection &&
                this.connectionMode === "remote" &&
                defaultAddress &&
                this.address === defaultAddress
            ) {
                return this._reuseConnectionForSlot(directSlot);
            }
            const input =
                directSlot !== null && defaultAddress
                    ? defaultAddress
                    : await this.vscode.window.showInputBox({
                          title: "KittyLink 网关地址",
                          prompt: "电脑 A 的局域网地址，例如 192.168.1.20:8765",
                          value: defaultAddress,
                          validateInput: (value) => {
                              try {
                                  parseGatewayAddress(value.trim());
                                  return null;
                              } catch (error) {
                                  return error.message;
                              }
                          }
                      });
            if (input === undefined) return null;
            address = String(input).trim();
            const parsed = parseGatewayAddress(address);
            await this.context.workspaceState.update("emberprobe.kittyLink.lastAddress", address);
            let tokens = this._tokens();
            connection = await KittyLinkConnection.connect(parsed.host, parsed.port);
            try {
                hello = await connection.hello({ token: tokens[address] || "" });
            } catch (error) {
                if (error.code !== "KITTYLINK_AUTH") {
                    connection.close();
                    throw error;
                }
                connection.close();
                const pairingCode = await this.vscode.window.showInputBox({
                    title: "KittyLink 一次性配对码",
                    prompt: "输入电脑 A 的 KittyLink 输出面板中显示的六位配对码",
                    password: true,
                    validateInput: (value) => /^\d{6}$/.test(value.trim()) || "请输入六位数字配对码"
                });
                if (pairingCode === undefined) return null;
                connection = await KittyLinkConnection.connect(parsed.host, parsed.port);
                try {
                    hello = await connection.hello({ pairingCode: pairingCode.trim() });
                } catch (error) {
                    connection.close();
                    throw error;
                }
            }
        }
        if (hello?.token) await this._saveToken(address, hello.token);
        let uartSupported = false;
        try {
            const capability = await connection.ping();
            uartSupported = capability?.uart === true;
        } catch {
            uartSupported = false;
        }

        let slots;
        try {
            const receivedSlots = Array.isArray(hello?.slots) ? hello.slots : await connection.slots();
            slots = receivedSlots.map((slot) => ({
                ...slot,
                scanVerified: slot.scanVerified ?? slot.scan_verified,
                waitingClients: Number(slot.waitingClients ?? slot.waiting_clients ?? 0)
            }));
            this._setSlots(slots);
        } catch (error) {
            connection.close();
            throw error;
        }
        if (authenticateOnly) {
            connection.close();
            return slots;
        }
        if (!slots.length) {
            connection.close();
            throw frameError("电脑 A 的发送端还没有已配置的接收端槽位");
        }
        const picked =
            directSlot !== null
                ? (() => {
                      const slot = slots.find((entry) => entry.slot === directSlot);
                      if (!slot) throw frameError(`槽位 ${directSlot} 不存在`);
                      if (slot.scanVerified !== false && !slot.online) {
                          throw frameError(`槽位 ${directSlot} 当前离线`);
                      }
                      return { slot };
                  })()
                : await this.vscode.window.showQuickPick(
                      slots.map((slot) => ({
                          label: `槽位 ${slot.slot} · ${slot.alias || `接收端 ${slot.slot}`}`,
                          description: slotStatusText(slot),
                          detail:
                              slot.online && Number.isFinite(slot.rssi) && slot.rssi > -128
                                  ? `RSSI ${slot.rssi} dBm`
                                  : "",
                          slot
                      })),
                      {
                          title: "选择 KittyLink 接收端",
                          placeHolder: "被占用的槽位可排队，当前使用者让出后自动接入"
                      }
                  );
        if (!picked) {
            connection.close();
            return null;
        }
        await this.disconnect({ quiet: true });
        let lease;
        try {
            lease = await connection.lease(picked.slot.slot, { wait: true });
        } catch (error) {
            connection.close();
            throw error;
        }
        if (lease.waiting) {
            return this._enterQueue(connection, picked.slot.slot, lease, {
                address,
                mode: localRequested ? "local" : "remote",
                uartSupported,
                slots
            });
        }
        const bridge = this._createDapBridge(connection, picked.slot.slot);
        try {
            await bridge.start();
        } catch (error) {
            await connection.release(picked.slot.slot).catch(() => {});
            connection.close();
            throw error;
        }
        this.connection = connection;
        this.bridge = bridge;
        this.slot = picked.slot.slot;
        this.address = address;
        this.connectionMode = localRequested ? "local" : "remote";
        this.uartSupported = uartSupported;
        this._uartSession.reset();
        await this._uartSession.start().catch((error) => {
            this.output.appendLine(`KittyLink UART start failed: ${error.message}`);
        });
        this._setSlots(slots.map((slot) => (slot.slot === this.slot ? { ...slot, busy: true } : slot)));
        await this.applyBindingForSlot(this.slot);
        this.onConnectionChanged?.();
        if (this.status().openOcdReady === false) {
            this.vscode.window.showWarningMessage(
                `KittyLink 虚拟探针只支持 OpenOCD；当前硬件后端是 ${this.status().backendDisplayName}。请在“MCU 配置 → 硬件后端”切换为 OpenOCD。`
            );
        }
        this.vscode.window.showInformationMessage(
            `KittyLink 已连接槽位 ${this.slot}（${picked.slot.alias || "未命名"}）；本机 CMSIS-DAP TCP 端口 ${bridge.boundPort}`
        );
        return this.virtualProbeDescriptor();
    }

    async disconnect({ quiet = false } = {}) {
        const bridge = this.bridge;
        const connection = this.connection;
        const activeSlot = this.slot;
        const queuedSlot = Number.isInteger(this.queuedSlot) ? this.queuedSlot : null;
        const slot = activeSlot ?? queuedSlot;
        const wasQueued = queuedSlot !== null;
        const extras = [...(this.extraSessions?.values?.() || [])];
        const extraSlots = new Set(extras.map((session) => session.slot));
        this.extraSessions?.clear?.();
        this.connectingAll = false;
        this._cancelQueueWait();
        this._dapInFlight = 0;
        this._lastDapAt = 0;
        await this._uartSession.stop({ sendClose: true }).catch(() => {});
        this.uartSupported = false;
        this.bridge = null;
        this.connection = null;
        this.slot = null;
        this.address = "";
        this.connectionMode = "";
        for (const extra of extras) {
            await extra.bridge.stop().catch(() => {});
            await extra.connection.release(extra.slot).catch(() => {});
            extra.connection.close();
        }
        if (bridge) await bridge.stop().catch(() => {});
        if (connection) {
            if (slot !== null) await connection.release(slot).catch(() => {});
            connection.close();
        }
        if (!quiet) {
            this.vscode.window.showInformationMessage(
                wasQueued
                    ? `KittyLink 已取消槽位 ${slot} 排队`
                    : slot === null
                      ? "KittyLink 已断开网关连接"
                      : `KittyLink 已断开并让出槽位 ${slot}`
            );
        }
        this._setSlots(
            this.slots.map((entry) =>
                extraSlots.has(entry.slot) || (!wasQueued && entry.slot === slot) ? { ...entry, busy: false } : entry
            )
        );
        this.onConnectionChanged?.();
    }

    async stopGateway() {
        if (this.connectionMode === "local") await this.disconnect({ quiet: true }).catch(() => {});
        const gateway = this.gateway;
        this.gateway = null;
        this.slots = [];
        if (gateway?.child && gateway.child.exitCode === null) {
            gateway.child.kill();
        }
        this._postStatus();
        this.onConnectionChanged?.();
    }

    async shutdown() {
        await this.disconnect({ quiet: true }).catch(() => {});
        await this.stopGateway();
        this.output.dispose();
    }

    _com0comDriverInstalled() {
        if (process.platform !== "win32") return false;
        if (!findCom0comSetupc()) return false;
        const root = process.env.SystemRoot || "C:\\Windows";
        return (
            fs.existsSync(path.join(root, "System32", "drivers", "com0com.sys")) ||
            fs.existsSync(path.join(root, "SysWOW64", "drivers", "com0com.sys"))
        );
    }

    _com0comWorkDir() {
        const root = this.context.globalStorageUri?.fsPath || os.tmpdir();
        const dir = path.join(root, "virtual-com");
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }

    async _listWindowsComPorts() {
        if (process.platform !== "win32") return [];
        return new Promise((resolve) => {
            const child = spawn("reg.exe", ["query", "HKLM\\HARDWARE\\DEVICEMAP\\SERIALCOMM"], {
                windowsHide: true,
                shell: false,
                stdio: ["ignore", "pipe", "pipe"]
            });
            let output = "";
            child.stdout.on("data", (chunk) => (output += chunk.toString("utf8")));
            child.once("error", () => resolve([]));
            child.once("exit", () => {
                const ports = [...output.matchAll(/\bCOM[1-9]\d{0,2}\b/gi)].map((match) => match[0].toUpperCase());
                resolve([...new Set(ports)]);
            });
        });
    }

    async _sha256File(file) {
        const data = await fs.promises.readFile(file);
        return crypto.createHash("sha256").update(data).digest("hex");
    }

    async _downloadCom0com() {
        const dir = this._com0comWorkDir();
        const zipPath = path.join(dir, "com0com-3.0.0.0-signed.zip");
        const exePath = path.join(dir, "com0com-setup-x64.exe");
        if (!fs.existsSync(zipPath) || (await this._sha256File(zipPath)) !== COM0COM_ZIP_SHA256) {
            const response = await fetch(COM0COM_DOWNLOAD_URL, {
                redirect: "follow",
                headers: { "User-Agent": "EmberProbe-KittyLink" }
            });
            if (!response.ok) throw new Error(`下载 com0com 失败：HTTP ${response.status}`);
            const bytes = Buffer.from(await response.arrayBuffer());
            await fs.promises.writeFile(zipPath, bytes);
            const actual = await this._sha256File(zipPath);
            if (actual !== COM0COM_ZIP_SHA256) {
                await fs.promises.rm(zipPath, { force: true });
                throw new Error(`com0com 安装包校验失败：${actual}`);
            }
        }
        if (fs.existsSync(exePath) && (await this._sha256File(exePath)) === COM0COM_X64_EXE_SHA256) {
            return exePath;
        }
        await new Promise((resolve, reject) => {
            yauzl.open(zipPath, { lazyEntries: true }, (error, zip) => {
                if (error || !zip) return reject(error || new Error("无法读取 com0com 压缩包"));
                let found = false;
                zip.on("error", reject);
                zip.on("end", () => {
                    if (!found) reject(new Error("com0com 压缩包中没有 x64 安装程序"));
                });
                zip.on("entry", (entry) => {
                    if (found || !/W7_x64_signed\.exe$/i.test(entry.fileName)) {
                        zip.readEntry();
                        return;
                    }
                    found = true;
                    zip.openReadStream(entry, (streamError, stream) => {
                        if (streamError || !stream) return reject(streamError || new Error("无法解压 com0com"));
                        const output = fs.createWriteStream(exePath);
                        stream.on("error", reject);
                        output.on("error", reject);
                        output.on("finish", () => resolve(undefined));
                        stream.pipe(output);
                    });
                });
                zip.readEntry();
            });
        });
        const actual = await this._sha256File(exePath);
        if (actual !== COM0COM_X64_EXE_SHA256) {
            await fs.promises.rm(exePath, { force: true });
            throw new Error(`com0com x64 安装程序校验失败：${actual}`);
        }
        return exePath;
    }

    _quotePowerShell(value) {
        return `'${String(value).replace(/'/g, "''")}'`;
    }

    async _runElevatedPowerShell(command, timeoutMs = 180000) {
        const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'; ${command}`, "utf16le").toString("base64");
        return new Promise((resolve, reject) => {
            const child = spawn(
                "powershell.exe",
                ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
                { windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] }
            );
            let output = "";
            const timer = setTimeout(() => {
                child.kill();
                reject(new Error("等待 Windows 管理员授权或安装超时"));
            }, timeoutMs);
            timer.unref?.();
            child.stdout.on("data", (chunk) => (output += chunk.toString("utf8")));
            child.stderr.on("data", (chunk) => (output += chunk.toString("utf8")));
            child.once("error", (error) => {
                clearTimeout(timer);
                reject(error);
            });
            child.once("exit", (code) => {
                clearTimeout(timer);
                if (code === 0) resolve(output);
                else reject(new Error(output.trim() || `管理员操作失败（退出码 ${code}）`));
            });
        });
    }

    async installVirtualComDriverInteractive() {
        if (process.platform !== "win32") {
            this.vscode.window.showWarningMessage("虚拟 COM 驱动安装目前仅支持 Windows。");
            return false;
        }
        if (this._com0comDriverInstalled()) return true;
        const confirmed = await this.vscode.window.showWarningMessage(
            "将下载并安装开源签名的 com0com 3.0.0.0 虚拟串口驱动。Windows 会弹出一次管理员授权；驱动用于为 VOFA、外部串口工具和 Agent 提供真实 COM 口。",
            { modal: true },
            "下载并安装"
        );
        if (confirmed !== "下载并安装") return false;
        const exePath = await this._downloadCom0com();
        const quotedExe = this._quotePowerShell(exePath);
        const command = `$p = Start-Process -FilePath ${quotedExe} -ArgumentList @('/S') -Verb RunAs -Wait -PassThru; exit $p.ExitCode`;
        await this._runElevatedPowerShell(command, 240000);
        for (let i = 0; i < 30 && !this._com0comDriverInstalled(); i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
        if (!this._com0comDriverInstalled()) {
            throw new Error(
                "com0com 安装程序已运行，但系统仍未加载 com0com.sys。请确认 UAC 授权完成，并重新运行安装。"
            );
        }
        this.vscode.window.showInformationMessage("com0com 虚拟串口驱动已安装。");
        return true;
    }

    async _ensureCom0comPairElevated() {
        const setupc = findCom0comSetupc();
        if (!setupc) throw new Error("未找到 com0com setupc.exe");
        const script = path.join(this.extensionPath, "resources", "kittylink", "win32-x64", "ensure-com0com-pair.ps1");
        if (!fs.existsSync(script)) throw new Error("扩展缺少 com0com 配对脚本");
        const outputPath = path.join(this._com0comWorkDir(), `pair-${Date.now()}.json`);
        const args = [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            script,
            "-Setupc",
            setupc,
            "-Output",
            outputPath
        ];
        const argList = args.map((arg) => this._quotePowerShell(arg)).join(",");
        const command =
            `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @(${argList}) ` +
            `-Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode`;
        await this._runElevatedPowerShell(command, 120000);
        const parsed = JSON.parse((await fs.promises.readFile(outputPath, "utf8")).replace(/^\uFEFF/, ""));
        if (!parsed.ok || !parsed.selected) {
            throw new Error(parsed.error || "com0com 未能创建 COM 端口对");
        }
        const clientPort = normalizeComPortName(parsed.selected.client);
        const bridgePort = normalizeComPortName(parsed.selected.bridge);
        if (!clientPort || !bridgePort || clientPort === bridgePort) {
            throw new Error("com0com 返回了无效的 COM 端口对");
        }
        return { clientPort, bridgePort };
    }

    async configureVirtualComInteractive() {
        if (process.platform !== "win32") {
            this.vscode.window.showWarningMessage(
                "当前系统不需要安装 com0com；请使用面板显示的本地 UART TCP/MCP 地址。"
            );
            return null;
        }
        let pair = this._virtualComPair();
        const ports = await this._listWindowsComPorts();
        if (pair && !(ports.includes(pair.clientPort) && ports.includes(pair.bridgePort))) {
            pair = null;
            await this.context.workspaceState.update(this.virtualComStateKey, null);
        }
        if (!pair) {
            if (!this._com0comDriverInstalled()) {
                const installed = await this.installVirtualComDriverInteractive().catch((error) => {
                    this.vscode.window.showErrorMessage(`虚拟串口驱动安装失败：${error.message}`);
                    return false;
                });
                if (!installed) return null;
            }
            pair = await this._ensureCom0comPairElevated().catch((error) => {
                this.vscode.window.showErrorMessage(`创建虚拟串口失败：${error.message}`);
                return null;
            });
            if (!pair) return null;
            await this.context.workspaceState.update(this.virtualComStateKey, pair);
        }
        if (this._uartSession.status().running) await this._uartSession.configure();
        this.vscode.window.showInformationMessage(
            `KittyLink 虚拟串口已就绪：VOFA、外部串口工具或 Agent 请打开 ${pair.clientPort}；${pair.bridgePort} 是 EmberProbe 内部端口，请勿打开。`
        );
        this._postStatus();
        return pair;
    }

    _resolveGatewayExecutable() {
        const configured = String(
            this.vscode.workspace.getConfiguration("emberprobe").get("kittyLink.gatewayPath", "") || ""
        ).trim();
        if (configured) return configured;
        const executable = process.platform === "win32" ? "kittylink-gateway.exe" : "kittylink-gateway";
        const candidates = [
            process.env.EMBERPROBE_KITTYLINK_GATEWAY,
            path.join(this.extensionPath, "resources", "kittylink", `${process.platform}-${process.arch}`, executable),
            path.join(this.extensionPath, "resources", "kittylink", executable)
        ].filter(Boolean);
        return candidates.find((candidate) => fs.existsSync(candidate)) || executable;
    }
}

module.exports = {
    FRAME,
    encodeFrame,
    parseGatewayAddress,
    nextEmptySlot,
    KittyLinkConnection,
    KittyLinkService
};
