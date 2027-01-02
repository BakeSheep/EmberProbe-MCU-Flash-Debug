"use strict";

const crypto = require("crypto");
const { isArrayBuffer } = require("node:util/types");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { EventEmitter, Disposable, Uri } = require("./vscode-shim");
const { buildThemeCss } = require("./theme-defaults");

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PENDING_MESSAGES = 256;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

const MIME_TYPES = Object.freeze({
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm"
});

function parseRequestTarget(url, origin) {
    try {
        const parsed = new URL(url || "/", origin);
        const { pathname } = parsed;
        const id = decodeURIComponent(pathname.slice(pathname.indexOf("/", 1) + 1));
        return { pathname, id, token: parsed.searchParams.get("token") || "" };
    } catch {
        return null;
    }
}

function timingSafeEqualString(a, b) {
    const ba = Buffer.from(String(a || ""), "utf8");
    const bb = Buffer.from(String(b || ""), "utf8");
    if (ba.length !== bb.length || !ba.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

const ZERO_PAD = Buffer.alloc(8);
const SPACE_PAD = Buffer.alloc(8, 0x20);

function encodeWsFrameHeader(opcode, length) {
    let header;
    if (length < 126) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = length;
    } else if (length < 65536) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 126;
        header.writeUInt16BE(length, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(length), 2);
    }
    return header;
}

function encodeWsFrame(opcode, payloadBuffer) {
    const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer || "");
    return Buffer.concat([encodeWsFrameHeader(opcode, payload.length), payload]);
}

const BINARY_TYPES = new Set([
    "ArrayBuffer",
    "DataView",
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array"
]);

function binaryTypeOf(value) {
    if (!value || typeof value !== "object") return null;
    if (isArrayBuffer(value)) return "ArrayBuffer";
    if (!ArrayBuffer.isView(value)) return null;
    const tag = Object.prototype.toString.call(value);
    if (tag === "[object Uint8Array]") return "Uint8Array";
    const name = tag.slice(8, -1);
    return BINARY_TYPES.has(name) ? name : null;
}

function extractBinary(value, pathSegments, bins, chunks, offsetState, stack) {
    const binType = binaryTypeOf(value);
    if (binType) {
        const raw =
            binType === "ArrayBuffer"
                ? Buffer.from(value)
                : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        const pad = (8 - (offsetState.offset & 7)) & 7;
        if (pad) {
            chunks.push(ZERO_PAD.subarray(0, pad));
            offsetState.offset += pad;
        }
        bins.push({
            path: pathSegments.slice(),
            type: binType,
            offset: offsetState.offset,
            byteLength: raw.byteLength
        });
        chunks.push(raw);
        offsetState.offset += raw.byteLength;
        return { changed: true, value: null };
    }
    if (!value || typeof value !== "object" || stack.has(value)) return { changed: false, value };

    if (Array.isArray(value)) {
        stack.add(value);
        let copy = null;
        for (let i = 0; i < value.length; i++) {
            pathSegments.push(i);
            const child = extractBinary(value[i], pathSegments, bins, chunks, offsetState, stack);
            pathSegments.pop();
            if (child.changed) {
                if (!copy) copy = value.slice();
                copy[i] = child.value;
            }
        }
        stack.delete(value);
        return copy ? { changed: true, value: copy } : { changed: false, value };
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return { changed: false, value };

    stack.add(value);
    let copy = null;
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        pathSegments.push(key);
        const child = extractBinary(value[key], pathSegments, bins, chunks, offsetState, stack);
        pathSegments.pop();
        if (child.changed) {
            if (!copy) copy = Object.assign(Object.create(proto), value);
            copy[key] = child.value;
        }
    }
    stack.delete(value);
    return copy ? { changed: true, value: copy } : { changed: false, value };
}

function hasBinary(value, stack) {
    if (!value || typeof value !== "object") return false;
    if (binaryTypeOf(value)) return true;
    if (stack.has(value)) return false;
    if (Array.isArray(value)) {
        stack.add(value);
        for (let i = 0; i < value.length; i++) {
            if (hasBinary(value[i], stack)) {
                stack.delete(value);
                return true;
            }
        }
        stack.delete(value);
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    stack.add(value);
    for (const key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key) && hasBinary(value[key], stack)) {
            stack.delete(value);
            return true;
        }
    }
    stack.delete(value);
    return false;
}

function prepareWsEnvelopeParts(obj) {
    if (!hasBinary(obj, new Set())) {
        const jsonBuf = Buffer.from(JSON.stringify(obj), "utf8");
        return { opcode: 0x1, parts: [jsonBuf], totalLength: jsonBuf.length };
    }
    const bins = [];
    const chunks = [];
    const offsetState = { offset: 0 };
    const extracted = extractBinary(obj, [], bins, chunks, offsetState, new Set());
    if (!bins.length) {
        const jsonBuf = Buffer.from(JSON.stringify(obj), "utf8");
        return { opcode: 0x1, parts: [jsonBuf], totalLength: jsonBuf.length };
    }
    const envelope = Object.assign({}, extracted.value, { __epBins: bins });
    const rawHeader = Buffer.from(JSON.stringify(envelope), "utf8");
    // Pad the JSON header with ASCII spaces so (4 + headerLen) is 8-byte aligned,
    // enabling zero-copy TypedArray views on the client ArrayBuffer.
    const headerPad = (8 - ((4 + rawHeader.length) & 7)) & 7;
    const headerTotal = rawHeader.length + headerPad;
    const headerLen = Buffer.allocUnsafe(4);
    headerLen.writeUInt32BE(headerTotal, 0);
    const parts = headerPad
        ? [headerLen, rawHeader, SPACE_PAD.subarray(0, headerPad), ...chunks]
        : [headerLen, rawHeader, ...chunks];
    return { opcode: 0x2, parts, totalLength: 4 + headerTotal + offsetState.offset };
}

function encodeWsEnvelope(obj) {
    const { opcode, parts, totalLength } = prepareWsEnvelopeParts(obj);
    return { opcode, payload: parts.length === 1 ? parts[0] : Buffer.concat(parts, totalLength) };
}

function createWsConnection(socket, onTextMessage, onClose) {
    let buffer = Buffer.alloc(0);
    let closed = false;
    let fragmentOpcode = 0;
    let fragmentChunks = [];
    let fragmentBytes = 0;

    function send(obj) {
        if (closed || socket.destroyed) return false;
        try {
            const { opcode, parts, totalLength } = prepareWsEnvelopeParts(obj);
            const frameHeader = encodeWsFrameHeader(opcode, totalLength);
            if (parts.length === 1 && totalLength < 4096) {
                socket.write(Buffer.concat([frameHeader, parts[0]], frameHeader.length + totalLength));
            } else {
                socket.cork();
                try {
                    socket.write(frameHeader);
                    for (let i = 0; i < parts.length; i++) socket.write(parts[i]);
                } finally {
                    socket.uncork();
                }
            }
            return true;
        } catch {
            return false;
        }
    }

    function close(code = 1000) {
        if (closed) return;
        closed = true;
        try {
            if (!socket.destroyed) {
                const payload = Buffer.alloc(2);
                payload.writeUInt16BE(code, 0);
                socket.write(encodeWsFrame(0x8, payload));
                socket.end();
            }
        } catch {
            socket.destroy();
        }
        onClose?.();
    }

    function handleFrame(opcode, payload) {
        if (opcode === 0x8) {
            close(1000);
            return;
        }
        if (opcode === 0x9) {
            if (!socket.destroyed) socket.write(encodeWsFrame(0xa, payload));
            return;
        }
        if (opcode === 0xa) return;
        if (opcode === 0x1) {
            onTextMessage(payload.toString("utf8"));
        }
    }

    function processChunk(chunk) {
        if (!chunk || !chunk.length || closed) return;
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        while (!closed && buffer.length >= 2) {
            const first = buffer[0];
            const second = buffer[1];
            const fin = (first & 0x80) !== 0;
            const opcode = first & 0x0f;
            const masked = (second & 0x80) !== 0;
            let payloadLen = second & 0x7f;
            let offset = 2;

            if (payloadLen === 126) {
                if (buffer.length < offset + 2) return;
                payloadLen = buffer.readUInt16BE(offset);
                offset += 2;
            } else if (payloadLen === 127) {
                if (buffer.length < offset + 8) return;
                const bigLen = buffer.readBigUInt64BE(offset);
                if (bigLen > BigInt(MAX_MESSAGE_BYTES)) {
                    close(1009);
                    return;
                }
                payloadLen = Number(bigLen);
                offset += 8;
            }

            if (opcode < 0x8) {
                if ((opcode === 0x0) !== (fragmentOpcode !== 0)) return close(1002);
                if (fragmentBytes + payloadLen > MAX_MESSAGE_BYTES) return close(1009);
            }
            if (masked && buffer.length < offset + 4) return;
            const totalLen = offset + (masked ? 4 : 0) + payloadLen;
            if (buffer.length < totalLen) return;

            let payload;
            if (masked) {
                const mask = buffer.subarray(offset, offset + 4);
                offset += 4;
                payload = Buffer.allocUnsafe(payloadLen);
                for (let i = 0; i < payloadLen; i++) {
                    payload[i] = buffer[offset + i] ^ mask[i & 3];
                }
            } else {
                payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
            }
            buffer = buffer.subarray(totalLen);

            if (opcode >= 0x8) {
                handleFrame(opcode, payload);
            } else if (opcode !== 0x0) {
                if (fin) {
                    handleFrame(opcode, payload);
                } else {
                    fragmentOpcode = opcode;
                    fragmentChunks = payload.length ? [payload] : [];
                    fragmentBytes = payload.length;
                }
            } else {
                if (payload.length) fragmentChunks.push(payload);
                fragmentBytes += payload.length;
                if (fin) {
                    const combined = Buffer.concat(fragmentChunks);
                    const op = fragmentOpcode;
                    fragmentOpcode = 0;
                    fragmentBytes = 0;
                    fragmentChunks = [];
                    handleFrame(op, combined);
                }
            }
        }
    }

    function start(head) {
        // The HTTP parser may have already received the first frame or part of it.
        processChunk(head);
        if (!closed) socket.on("data", processChunk);
    }

    socket.on("close", () => {
        if (!closed) {
            closed = true;
            onClose?.();
        }
    });
    socket.on("error", () => {
        if (!closed) {
            closed = true;
            onClose?.();
        }
    });

    return { start, send, close, isOpen: () => !closed && !socket.destroyed };
}

function escapeAttribute(value) {
    return String(value).replace(/[&"<]/g, (ch) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;" })[ch]);
}

function jsonForInlineScript(value) {
    return JSON.stringify(value)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/&/g, "\\u0026")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

function extractNonce(html) {
    const metaMatch = /<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*content=["']([^"']*)["']/i.exec(html);
    if (metaMatch) {
        const nonceMatch = /'nonce-([^']+)'/.exec(metaMatch[1]);
        if (nonceMatch) return nonceMatch[1];
    }
    const scriptMatch = /<script\b[^>]*\bnonce=["']([^"']+)["']/i.exec(html);
    return scriptMatch ? scriptMatch[1] : "";
}

function injectClionPrelude(html, { origin, wsOrigin, port, token, viewId, themeKind, themeCss, state }) {
    const raw = String(html || "");
    const nonce = extractNonce(raw) || crypto.randomBytes(16).toString("base64url");
    const nonceAttr = ` nonce="${escapeAttribute(nonce)}"`;
    const csp =
        [
            "default-src 'none'",
            `img-src ${origin} data: blob:`,
            `font-src ${origin} data:`,
            `connect-src ${origin} ${wsOrigin}`,
            `script-src ${origin} 'nonce-${nonce}'`,
            `style-src ${origin} 'nonce-${nonce}' 'unsafe-inline'`
        ].join(";") + ";";
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">`;

    let patched = raw;
    let replacedCsp = false;
    patched = patched.replace(/<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, () => {
        if (replacedCsp) return "";
        replacedCsp = true;
        return cspMeta;
    });
    if (!replacedCsp) {
        if (/<head[^>]*>/i.test(patched)) {
            patched = patched.replace(/<head[^>]*>/i, (match) => `${match}${cspMeta}`);
        } else {
            patched = `${cspMeta}${patched}`;
        }
    }

    const wsUrl = `${wsOrigin}/ws/${encodeURIComponent(viewId)}?token=${encodeURIComponent(token)}`;
    const preludeSrc = `${origin}/prelude.js?token=${encodeURIComponent(token)}`;
    const injection = [
        `<style id="clion-theme-vars"${nonceAttr}>${themeCss}</style>`,
        `<script${nonceAttr}>window.__EMBERPROBE_CLION__=${jsonForInlineScript({ viewId, wsUrl, nonce, themeKind: themeKind === "light" ? "light" : "dark", state: state || {} })};</script>`,
        `<script${nonceAttr} src="${escapeAttribute(preludeSrc)}"></script>`
    ].join("\n");

    if (/<\/head>/i.test(patched)) {
        return patched.replace(/<\/head>/i, `${injection}\n</head>`);
    }
    return `${injection}\n${patched}`;
}

class WebviewHostManager {
    /**
     * @param {{ rpc?: any, themeKind?: "dark" | "light", themeOverrides?: Record<string, string> }} [options]
     */
    constructor(options = {}) {
        this._rpc = options.rpc || null;
        this._token = crypto.randomBytes(32).toString("hex");
        this._server = null;
        this._port = 0;
        this._preludeJs = fs.readFileSync(path.join(__dirname, "prelude.js"), "utf8");
        this._themeKind = options.themeKind === "light" ? "light" : "dark";
        this._themeOverrides = options.themeOverrides || {};
        this._themeCss = buildThemeCss(this._themeKind, this._themeOverrides);

        this._assets = new Map();
        this._assetKeysByPath = new Map();
        this._providers = new Map();
        this._views = new Map();
        this._panelCounter = 0;
        this._sockets = new Set();
    }

    get port() {
        return this._port;
    }

    get token() {
        return this._token;
    }

    get origin() {
        return `http://127.0.0.1:${this._port}`;
    }

    get wsOrigin() {
        return `ws://127.0.0.1:${this._port}`;
    }

    viewUrl(viewId) {
        return `${this.origin}/views/${encodeURIComponent(viewId)}?token=${encodeURIComponent(this._token)}`;
    }

    async start() {
        if (this._server) return this._port;
        this._server = http.createServer((req, res) => this._handleHttp(req, res));
        this._server.on("upgrade", (req, socket, head) => this._handleUpgrade(req, socket, head));
        await new Promise((resolve, reject) => {
            this._server.once("error", reject);
            this._server.listen(0, "127.0.0.1", () => {
                this._server.off("error", reject);
                const addr = this._server.address();
                this._port = typeof addr === "object" && addr ? addr.port : 0;
                resolve(this._port);
            });
        });
        return this._port;
    }

    async stop() {
        for (const ws of [...this._sockets]) ws.close(1001);
        this._sockets.clear();
        for (const entry of [...this._views.values()]) {
            entry.disposeInternal();
        }
        this._views.clear();
        if (this._server) {
            const server = this._server;
            this._server = null;
            await new Promise((resolve) => server.close(() => resolve()));
        }
    }

    setTheme(kind, overrides = {}) {
        this._themeKind = kind === "light" ? "light" : "dark";
        this._themeOverrides = overrides && typeof overrides === "object" ? { ...overrides } : {};
        this._themeCss = buildThemeCss(this._themeKind, this._themeOverrides);
        for (const entry of this._views.values()) {
            for (const ws of entry.sockets) {
                ws.send({ kind: "theme", themeKind: this._themeKind, css: this._themeCss });
            }
        }
    }

    registerViewProvider(viewId, provider, options) {
        this._providers.set(viewId, { provider, options });
    }

    resolveView(viewId) {
        const reg = this._providers.get(viewId);
        if (!reg) return null;
        if (this._views.has(viewId)) return this._views.get(viewId).handle;
        const entry = this._createViewEntry(viewId, viewId, "view");
        this._views.set(viewId, entry);
        reg.provider.resolveWebviewView(entry.handle);
        return entry.handle;
    }

    createPanel(viewType, title, _showOptions, _panelOptions) {
        this._panelCounter += 1;
        const viewId = `${viewType}-${this._panelCounter}`;
        const entry = this._createViewEntry(viewId, title || viewType, "panel", viewType);
        this._views.set(viewId, entry);
        if (this._rpc) {
            this._rpc.notify("ui.openPanel", {
                viewId,
                viewType,
                title: entry.title,
                url: this.viewUrl(viewId)
            });
        }
        return entry.handle;
    }

    setVisibility(viewId, visible, active = visible) {
        if (typeof visible !== "boolean") return;
        this._views.get(viewId)?.setVisibility(visible, typeof active === "boolean" ? active : visible);
    }

    closePanel(viewId) {
        const entry = this._views.get(viewId);
        if (!entry) return false;
        entry.handle.dispose();
        return true;
    }

    listViews() {
        return [...this._views.values()].map((entry) => ({
            viewId: entry.viewId,
            kind: entry.kind,
            title: entry.title,
            url: this.viewUrl(entry.viewId)
        }));
    }

    _registerAsset(uri) {
        const fsPath = uri?.fsPath ? path.resolve(uri.fsPath) : path.resolve(String(uri || ""));
        let key = this._assetKeysByPath.get(fsPath);
        if (!key) {
            const hash = crypto.createHash("sha256").update(fsPath).digest("hex").slice(0, 16);
            const safeBase = path.basename(fsPath).replace(/[^a-zA-Z0-9._-]/g, "_");
            key = `${hash}-${safeBase}`;
            this._assetKeysByPath.set(fsPath, key);
            this._assets.set(key, fsPath);
        }
        return Uri.parse(`${this.origin}/assets/${encodeURIComponent(key)}?token=${encodeURIComponent(this._token)}`);
    }

    _createViewEntry(viewId, initialTitle, kind, viewType = viewId) {
        const self = this;
        const onDidReceiveMessage = new EventEmitter();
        const onDidDispose = new EventEmitter();
        const onDidChangeViewState = new EventEmitter();
        const onDidChangeVisibility = new EventEmitter();
        const sockets = new Set();
        const pendingMessages = [];
        let html = "";
        let title = String(initialTitle || "");
        let state = {};
        let disposed = false;

        const webview = {
            options: {},
            get cspSource() {
                return self.origin;
            },
            get html() {
                return html;
            },
            set html(value) {
                html = String(value || "");
                pendingMessages.length = 0;
                if (sockets.size) {
                    for (const ws of sockets) ws.send({ kind: "reload" });
                } else if (self._rpc) {
                    self._rpc.notify("ui.reloadView", { viewId, url: self.viewUrl(viewId) });
                }
            },
            asWebviewUri: (uri) => self._registerAsset(uri),
            postMessage: async (message) => {
                if (disposed) return false;
                let delivered = false;
                for (const ws of sockets) {
                    if (ws.send({ kind: "message", data: message })) delivered = true;
                }
                if (!delivered) {
                    if (pendingMessages.length >= MAX_PENDING_MESSAGES) {
                        pendingMessages.shift();
                        entryState.droppedMessages = true;
                    }
                    pendingMessages.push(message);
                }
                return delivered;
            },
            onDidReceiveMessage: onDidReceiveMessage.event
        };

        const handle = {
            viewId,
            viewType,
            webview,
            active: kind === "panel",
            visible: kind === "panel",
            get title() {
                return title;
            },
            set title(nextTitle) {
                title = String(nextTitle || "");
                if (kind === "panel" && self._rpc && !disposed) {
                    self._rpc.notify("ui.updatePanelTitle", { viewId, title });
                }
            },
            onDidDispose: onDidDispose.event,
            onDidChangeViewState: onDidChangeViewState.event,
            onDidChangeVisibility: onDidChangeVisibility.event,
            show(preserveFocus = false) {
                if (self._rpc && !disposed) {
                    self._rpc.notify("ui.revealView", { viewId, preserveFocus: preserveFocus === true });
                }
            },
            reveal(_column, preserveFocus = false) {
                if (self._rpc && !disposed) {
                    self._rpc.notify("ui.revealView", { viewId, preserveFocus: preserveFocus === true });
                }
            },
            dispose() {
                if (disposed) return;
                disposed = true;
                self._views.delete(viewId);
                pendingMessages.length = 0;
                for (const ws of [...sockets]) ws.close(1000);
                sockets.clear();
                onDidDispose.fire();
                onDidReceiveMessage.dispose();
                onDidDispose.dispose();
                onDidChangeViewState.dispose();
                onDidChangeVisibility.dispose();
                if (kind === "panel" && self._rpc) {
                    self._rpc.notify("ui.closePanel", { viewId });
                }
            }
        };

        const entryState = { droppedMessages: false };
        return {
            viewId,
            viewType,
            kind,
            handle,
            sockets,
            pendingMessages,
            entryState,
            get title() {
                return title;
            },
            getHtml: () => html,
            getState: () => state,
            setState: (next) => {
                state = next && typeof next === "object" ? next : {};
            },
            setVisibility: (visible, active = visible) => {
                const nextActive = visible ? active !== false : false;
                if (disposed || (handle.visible === visible && handle.active === nextActive)) return;
                handle.visible = visible;
                handle.active = nextActive;
                if (kind === "panel") onDidChangeViewState.fire({ webviewPanel: handle });
                else onDidChangeVisibility.fire();
            },
            emitMessage: (msg) => {
                if (!disposed) onDidReceiveMessage.fire(msg);
            },
            disposeInternal: () => {
                disposed = true;
                pendingMessages.length = 0;
                for (const ws of [...sockets]) ws.close(1001);
                sockets.clear();
                onDidReceiveMessage.dispose();
                onDidDispose.dispose();
                onDidChangeViewState.dispose();
                onDidChangeVisibility.dispose();
            }
        };
    }

    _handleHttp(req, res) {
        const parsed = parseRequestTarget(req.url, this.origin);
        if (!parsed) {
            res.writeHead(400);
            res.end();
            return;
        }
        if (!timingSafeEqualString(parsed.token, this._token)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Forbidden");
            return;
        }

        if (parsed.pathname === "/prelude.js") {
            res.writeHead(200, {
                "Content-Type": "application/javascript; charset=utf-8",
                "Cache-Control": "no-store"
            });
            res.end(this._preludeJs);
            return;
        }

        if (parsed.pathname.startsWith("/views/")) {
            const viewId = parsed.id;
            if (!this._views.has(viewId) && this._providers.has(viewId)) {
                this.resolveView(viewId);
            }
            const entry = this._views.get(viewId);
            if (!entry) {
                res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                res.end(`Unknown view: ${viewId}`);
                return;
            }
            const finalHtml = injectClionPrelude(entry.getHtml(), {
                origin: this.origin,
                wsOrigin: this.wsOrigin,
                port: this._port,
                token: this._token,
                viewId,
                themeKind: this._themeKind,
                themeCss: this._themeCss,
                state: entry.getState()
            });
            res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-store"
            });
            res.end(finalHtml);
            return;
        }

        if (parsed.pathname.startsWith("/assets/")) {
            const key = parsed.id;
            const filePath = this._assets.get(key);
            if (!filePath) {
                res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                res.end("Asset not found");
                return;
            }
            const ext = path.extname(filePath).toLowerCase();
            const contentType = MIME_TYPES[ext] || "application/octet-stream";
            const stream = fs.createReadStream(filePath);
            stream.once("error", () => {
                if (res.headersSent) return res.destroy();
                res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                res.end("Asset not found");
            });
            res.once("close", () => stream.destroy());
            stream.once("open", () => {
                res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "private, max-age=3600" });
                stream.pipe(res);
            });
            return;
        }

        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
    }

    _handleUpgrade(req, socket, head) {
        const parsed = parseRequestTarget(req.url, this.origin);
        if (!parsed) {
            socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
            return;
        }
        if (!timingSafeEqualString(parsed.token, this._token)) {
            socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
            socket.destroy();
            return;
        }
        if (!parsed.pathname.startsWith("/ws/")) {
            socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
            socket.destroy();
            return;
        }
        const viewId = parsed.id;
        const entry = this._views.get(viewId);
        if (!entry) {
            socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
            socket.destroy();
            return;
        }
        const key = req.headers["sec-websocket-key"];
        if (!key) {
            socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
            socket.destroy();
            return;
        }
        const accept = crypto
            .createHash("sha1")
            .update(String(key) + WS_MAGIC)
            .digest("base64");
        socket.setNoDelay?.(true);
        socket.write(
            [
                "HTTP/1.1 101 Switching Protocols",
                "Upgrade: websocket",
                "Connection: Upgrade",
                `Sec-WebSocket-Accept: ${accept}`,
                "",
                ""
            ].join("\r\n")
        );

        let ws;
        ws = createWsConnection(
            socket,
            (text) => {
                let envelope;
                try {
                    envelope = JSON.parse(text);
                } catch {
                    return;
                }
                if (!envelope || typeof envelope !== "object") return;
                if (envelope.kind === "state") {
                    entry.setState(envelope.data);
                    return;
                }
                if (envelope.kind === "message") {
                    entry.emitMessage(envelope.data);
                }
            },
            () => {
                entry.sockets.delete(ws);
                this._sockets.delete(ws);
            }
        );
        entry.sockets.add(ws);
        this._sockets.add(ws);
        ws.send({ kind: "theme", themeKind: this._themeKind, css: this._themeCss });
        if (entry.entryState?.droppedMessages) {
            entry.entryState.droppedMessages = false;
            entry.pendingMessages.length = 0;
            ws.send({ kind: "reload" });
        } else if (entry.pendingMessages.length) {
            const queued = entry.pendingMessages.splice(0);
            for (const msg of queued) ws.send({ kind: "message", data: msg });
        }
        ws.start(head);
    }
}

module.exports = {
    WebviewHostManager,
    encodeWsFrame,
    encodeWsEnvelope,
    injectClionPrelude,
    extractNonce,
    Disposable
};
