"use strict";

const { EventEmitter } = require("events");
const { scenario } = require("../../../test/helpers/scenario");
const { FakeClock } = require("../../../test/helpers/fake-clock");
const { waitFor } = require("../../../test/helpers/wait");
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const { JSDOM } = require("jsdom");
const os = require("os");
const path = require("path");
const { WebviewHostManager, encodeWsFrame, encodeWsEnvelope } = require("../http-bridge");
const { createVscodeShim, createExtensionContext, installVscodeHook } = require("../vscode-shim");
const { encodeViewport, decodeViewport } = require("../../../src/webview/liveWatch/chartTransport");
const vm = require("vm");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

function httpGet(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () =>
                resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
            );
        }).on("error", reject);
    });
}

function maskClientTextFrame(text) {
    const payload = Buffer.from(text, "utf8");
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
    let header;
    if (payload.length < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x81;
        header[1] = 0x80 | payload.length;
    } else {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
    }
    return Buffer.concat([header, mask, masked]);
}

function openWsClient(url) {
    const parsed = new URL(url);
    const key = crypto.randomBytes(16).toString("base64");
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: parsed.hostname,
            port: parsed.port,
            path: parsed.pathname + parsed.search,
            headers: {
                Connection: "Upgrade",
                Upgrade: "websocket",
                "Sec-WebSocket-Key": key,
                "Sec-WebSocket-Version": "13"
            }
        });
        req.on("error", reject);
        req.on("upgrade", (res, socket, head) => {
            const expectedAccept = crypto
                .createHash("sha1")
                .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
                .digest("base64");
            assert.strictEqual(
                res.headers["sec-websocket-accept"],
                expectedAccept,
                "Sec-WebSocket-Accept must match RFC 6455 GUID"
            );
            let buffer = Buffer.isBuffer(head) ? Buffer.from(head) : Buffer.alloc(0);
            const messages = [];
            const waiters = [];
            const drain = () => {
                while (buffer.length >= 2) {
                    const opcode = buffer[0] & 0x0f;
                    let len = buffer[1] & 0x7f;
                    let offset = 2;
                    if (len === 126) {
                        if (buffer.length < 4) return;
                        len = buffer.readUInt16BE(2);
                        offset = 4;
                    } else if (len === 127) {
                        if (buffer.length < 10) return;
                        len = Number(buffer.readBigUInt64BE(2));
                        offset = 10;
                    }
                    if (buffer.length < offset + len) return;
                    const payload = buffer.subarray(offset, offset + len);
                    buffer = buffer.subarray(offset + len);
                    if (opcode === 0x1) {
                        const msg = JSON.parse(payload.toString("utf8"));
                        if (waiters.length) waiters.shift()(msg);
                        else messages.push(msg);
                    }
                }
            };
            drain();
            socket.on("data", (chunk) => {
                buffer = Buffer.concat([buffer, chunk]);
                drain();
            });
            resolve({
                send(obj) {
                    socket.write(maskClientTextFrame(JSON.stringify(obj)));
                },
                nextMessage(timeoutMs = 5000) {
                    if (messages.length) return Promise.resolve(messages.shift());
                    return new Promise((res, rej) => {
                        const timer = setTimeout(() => rej(new Error("WebSocket message timeout")), timeoutMs);
                        waiters.push((msg) => {
                            clearTimeout(timer);
                            res(msg);
                        });
                    });
                },
                close() {
                    try {
                        socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
                        socket.end();
                    } catch {
                        socket.destroy();
                    }
                }
            });
        });
        req.end();
    });
}

function extractAssetUrls(html) {
    const urls = [];
    const re = /(?:src|href)=["'](http:\/\/127\.0\.0\.1:\d+\/[^"']+)["']/gi;
    let match;
    while ((match = re.exec(html)) !== null) {
        urls.push(match[1].replace(/&amp;/g, "&"));
    }
    return urls;
}

async function run() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-clion-http-"));
    const storageDir = path.join(tmpDir, "storage");
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });

    const openedPanels = [];
    const fakeRpc = {
        notify(method, params) {
            if (method === "ui.openPanel") openedPanels.push(params);
        },
        request: async () => undefined
    };

    const webviewHost = new WebviewHostManager({ rpc: fakeRpc, themeKind: "dark" });
    await webviewHost.start();

    const vscode = createVscodeShim({
        extensionPath: REPO_ROOT,
        workspaceFolders: [workspaceDir],
        isTrusted: true,
        language: "zh-cn",
        appName: "CLion",
        rpc: fakeRpc,
        webviewHost
    });
    const uninstall = installVscodeHook(vscode);
    const context = createExtensionContext({ extensionPath: REPO_ROOT, storageDir });

    async function waitForViewHtml(url) {
        const viewId = decodeURIComponent(new URL(url).pathname.slice("/views/".length));
        webviewHost.resolveView(viewId);
        await waitFor(() => !!webviewHost._views.get(viewId)?.getHtml(), "Expected HTML for " + viewId, 5000);
        const res = await httpGet(url);
        assert.strictEqual(res.status, 200);
        assert.ok(res.body.includes("prelude.js"));
        assert.doesNotMatch(res.body, /(?:href|src)="[^"]*\/assets\//);
        return res;
    }

    let ext;
    let ws;
    try {
        delete require.cache[require.resolve(path.join(REPO_ROOT, "src", "extension.js"))];
        ext = require(path.join(REPO_ROOT, "src", "extension.js"));
        await ext.activate(context);

        await scenario("Hidden tool windows do not start visible and only emit actual transitions", () => {
            const id = "test.visibility";
            webviewHost.registerViewProvider(id, { resolveWebviewView() {} });
            const view = webviewHost.resolveView(id);
            const seen = [];
            view.onDidChangeVisibility(() => seen.push(view.visible));
            assert.strictEqual(view.visible, false);
            for (const value of ["true", true, true, false]) webviewHost.setVisibility(id, value);
            view.dispose();
            webviewHost.setVisibility(id, true);
            assert.deepStrictEqual(seen, [true, false]);
        });

        // Auth & 404 guards.
        const badToken = await httpGet(`${webviewHost.origin}/views/mcu-vscode.mainView?token=wrong`);
        assert.strictEqual(badToken.status, 403);
        const missing = await httpGet(`${webviewHost.origin}/nope?token=${webviewHost.token}`);
        assert.strictEqual(missing.status, 404);

        await scenario("Malformed paths and missing registered assets fail without stopping the host", async () => {
            for (const route of ["views", "assets"]) {
                const response = await httpGet(webviewHost.origin + "/" + route + "/%?token=" + webviewHost.token);
                assert.strictEqual(response.status, 400);
            }
            let rejection;
            webviewHost._handleUpgrade(
                { url: "/ws/%?token=" + webviewHost.token },
                { end: (line) => (rejection = line) }
            );
            assert.match(rejection, /400 Bad Request/);
            const asset = webviewHost._registerAsset(vscode.Uri.file(path.join(tmpDir, "removed.js")));
            assert.strictEqual((await httpGet(asset.toString())).status, 404);
        });

        // The bridge injects its prelude and theme into the self-contained sidebar.
        const sidebarRes = await waitForViewHtml(webviewHost.viewUrl("mcu-vscode.mainView"));
        assert.ok(sidebarRes.body.includes("clion-theme-vars"));
        assert.ok(sidebarRes.body.includes("ws://127.0.0.1:"));
        scenario("The sidebar and CLion prelude share the CSP nonce without cached sidebar files", () => {
            const dom = new JSDOM(sidebarRes.body);
            try {
                const doc = dom.window.document;
                const policy = doc.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
                const nonce = doc.querySelector("#clion-theme-vars").nonce;
                assert.ok(nonce && policy.includes(`'nonce-${nonce}'`));
                assert.strictEqual(doc.querySelector("link[rel=stylesheet],script[src*='/assets/']"), null);
                assert.ok(doc.querySelector("style:not(#clion-theme-vars)").textContent.includes(".mark svg"));
                assert.ok(doc.querySelector("body script").textContent.includes("window.__LANG__"));
                for (const tag of doc.querySelectorAll("style,script")) assert.strictEqual(tag.nonce, nonce);
            } finally {
                dom.window.close();
            }
        });
        for (const assetUrl of extractAssetUrls(sidebarRes.body)) {
            const assetRes = await httpGet(assetUrl);
            assert.strictEqual(assetRes.status, 200, `Asset should return 200: ${assetUrl}`);
        }

        const rttRes = await waitForViewHtml(webviewHost.viewUrl("emberprobe.rttTerminal"));
        assert.ok(rttRes.body.includes("clion-theme-vars"));
        for (const assetUrl of extractAssetUrls(rttRes.body)) {
            const assetRes = await httpGet(assetUrl);
            assert.strictEqual(assetRes.status, 200, `RTT asset should return 200: ${assetUrl}`);
        }

        // Verify Live Watch dynamic panel creation and asset loading.
        await vscode.commands.executeCommand("mcu-vscode.openLiveWatch");
        assert.strictEqual(openedPanels.length, 1);
        const liveRes = await waitForViewHtml(openedPanels[0].url);
        for (const assetUrl of extractAssetUrls(liveRes.body)) {
            const assetRes = await httpGet(assetUrl);
            assert.strictEqual(assetRes.status, 200, `LiveWatch asset should return 200: ${assetUrl}`);
        }

        await scenario("WebSocket upgrade bytes precede data and close ends dispatch", async () => {
            const panel = webviewHost.createPanel("test", "test");
            const seen = [];
            panel.webview.onDidReceiveMessage((message) => seen.push(message));
            const request = {
                url: "/ws/" + panel.viewId + "?token=" + webviewHost.token,
                headers: { "sec-websocket-key": crypto.randomBytes(16).toString("base64") }
            };
            const message = (data) => maskClientTextFrame(JSON.stringify({ kind: "message", data }));
            const socket = new EventEmitter();
            const writes = [];
            socket.write = (frame) => writes.push(frame);
            socket.end = () => {};
            const first = message(1);
            webviewHost._handleUpgrade(request, socket, first);
            socket.emit("data", message(2));
            await new Promise((resolve) => setImmediate(resolve));
            assert.deepStrictEqual(seen, [1, 2]);
            const close = maskClientTextFrame("");
            close[0] = 0x88;
            socket.emit("data", Buffer.concat([close, message(3)]));
            assert.deepStrictEqual(seen, [1, 2]);

            const fragment = message(4);
            fragment[0] = 0x01;
            const next = new EventEmitter();
            next.write = socket.write;
            next.end = socket.end;
            webviewHost._handleUpgrade(request, next, Buffer.alloc(0));
            const prefix = maskClientTextFrame('{"kind":"message",');
            prefix[0] = 0x01;
            const suffix = maskClientTextFrame('"data":4}');
            suffix[0] = 0x80;
            next.emit("data", Buffer.concat([prefix, suffix]));
            assert.deepStrictEqual(seen, [1, 2, 4]);
            next.emit("data", fragment);
            const header = Buffer.alloc(14);
            header[0] = 0x80;
            header[1] = 0xff;
            header.writeBigUInt64BE(64n * 1024n * 1024n, 2);
            next.emit("data", header);
            assert.strictEqual(writes.at(-1).readUInt16BE(2), 1009, "limit applies to the entire message");
            panel.dispose();
        });

        // Verify WebSocket handshake, theme push, and real sidebar ready response.
        ws = await openWsClient(`${webviewHost.wsOrigin}/ws/mcu-vscode.mainView?token=${webviewHost.token}`);
        const themeEnvelope = await ws.nextMessage();
        assert.strictEqual(themeEnvelope.kind, "theme");
        assert.ok(themeEnvelope.css.includes("--vscode-sideBar-background:"));

        ws.send({ kind: "message", data: { type: "initCheck" } });
        const receivedTypes = new Set();
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline && !receivedTypes.has("initSuccess")) {
            const env = await ws.nextMessage(Math.max(200, deadline - Date.now()));
            if (env.kind === "message" && env.data?.type) receivedTypes.add(env.data.type);
        }
        assert.ok(receivedTypes.has("initSuccess"), `Expected initSuccess after initCheck, got: ${[...receivedTypes]}`);

        // Verify messages posted while disconnected are buffered and flushed on reconnect.
        ws.close();
        const sidebarView = webviewHost._views.get("mcu-vscode.mainView");
        await waitFor(() => sidebarView.sockets.size === 0, "Sidebar socket did not close");
        await sidebarView.handle.webview.postMessage({ type: "connectedProbes", probes: [] });
        const pendingDeployment = {
            type: "deploymentState",
            enabled: true,
            activeProfileId: "internal-app",
            activeMode: "internal",
            profiles: [{ id: "internal-app", extraImageCount: 1 }],
            storageBars: [
                {
                    kind: "internal",
                    partitionIssue: { key: "deployment.singleSector", params: { item: "STM32H750VB" } }
                }
            ]
        };
        await sidebarView.handle.webview.postMessage(pendingDeployment);
        const delivered = await sidebarView.handle.webview.postMessage({
            type: "svdStatus",
            state: "configured",
            key: "svd.configured",
            path: "/mock/device.svd"
        });
        assert.strictEqual(delivered, false, "postMessage should report undelivered when no socket is open");
        ws = await openWsClient(`${webviewHost.wsOrigin}/ws/mcu-vscode.mainView?token=${webviewHost.token}`);
        const reconnectedTheme = await ws.nextMessage();
        assert.strictEqual(reconnectedTheme.kind, "theme");
        const until = Date.now() + 4000;
        let flushed, restoredDeployment;
        do {
            flushed = await ws.nextMessage(Math.max(1, until - Date.now()));
            if (flushed.data?.type === "deploymentState" && flushed.data.enabled) restoredDeployment = flushed.data;
        } while (flushed.data?.path !== "/mock/device.svd" && Date.now() < until);
        assert.deepStrictEqual(restoredDeployment, pendingDeployment);
        assert.strictEqual(flushed.data?.path, "/mock/device.svd");
        assert.strictEqual(flushed.kind, "message");
        assert.strictEqual(flushed.data.type, "svdStatus");
        assert.strictEqual(flushed.data.state, "configured");

        scenario("An ArrayBuffer from another JS context keeps its binary bytes", () => {
            const data = vm.runInNewContext("Uint8Array.from([1,2,3]).buffer");
            const frame = encodeWsEnvelope({ data });
            assert.equal(frame.opcode, 2);
            assert.deepStrictEqual(frame.payload.subarray(-3), Buffer.from([1, 2, 3]));
        });

        await scenario("Reconnect keeps UI state and initialization but never replays user commands", async () => {
            const clock = new FakeClock();
            const sent = [];
            let socket;
            let offline = false;
            const sandbox = {
                setTimeout: clock.schedule,
                clearTimeout: clock.cancel,
                window: { __EMBERPROBE_CLION__: { wsUrl: "ws://example.invalid" }, addEventListener() {} },
                document: {
                    readyState: "complete",
                    documentElement: { lang: "zh-CN" },
                    body: { appendChild() {} },
                    createElement: () => ({
                        addEventListener() {},
                        setAttribute() {},
                        showModal() {
                            offline = this.textContent;
                        },
                        close() {
                            offline = false;
                        },
                        remove() {}
                    })
                },
                WebSocket: class extends EventEmitter {
                    static OPEN = 1;
                    constructor() {
                        super();
                        this.readyState = 0;
                        socket = this;
                    }
                    addEventListener(type, fn) {
                        this.on(type, fn);
                    }
                    send(text) {
                        sent.push(JSON.parse(text));
                    }
                }
            };
            vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "prelude.js"), "utf8"), sandbox);
            const api = sandbox.window.acquireVsCodeApi();
            api.postMessage({ type: "samplingArchiveInfo", historyRevision: 1 });
            api.postMessage({ type: "samplingArchiveInfo", openExport: true, historyRevision: 1 });
            api.postMessage({ type: "ready" });
            socket.readyState = 1;
            socket.emit("open");
            assert.deepStrictEqual(sent.shift().data, { type: "samplingArchiveInfo", historyRevision: 1 });
            assert.deepStrictEqual(sent.shift(), { kind: "message", data: { type: "ready" } });
            socket.readyState = 3;
            socket.emit("close");
            assert.strictEqual(offline, "正在重新连接 EmberProbe…");
            api.postMessage({ type: "samplingArchiveInfo", openExport: true });
            api.setState({ zoom: 1 });
            api.postMessage({ type: "command", command: "mcu-vscode.download" });
            api.setState({ zoom: 2 });
            await clock.advance(500);
            socket.readyState = 1;
            socket.emit("open");
            assert.ok(!offline);
            assert.deepStrictEqual(sent, [{ kind: "state", data: { zoom: 2 } }]);
        });

        // Verify binary WebSocket framing preserves packed chart viewport TypedArrays end-to-end through prelude.js.
        await new Promise((resolve, reject) => {
            const preludeSrc = fs.readFileSync(path.join(__dirname, "..", "prelude.js"), "utf8");
            const listeners = { open: [], message: [], close: [], error: [] };
            let fakeWs = null;
            const dispatched = [];
            const sandbox = {
                console,
                setTimeout,
                clearTimeout,
                TextDecoder,
                ArrayBuffer,
                DataView,
                Int8Array,
                Uint8Array,
                Uint8ClampedArray,
                Int16Array,
                Uint16Array,
                Int32Array,
                Uint32Array,
                Float32Array,
                Float64Array,
                BigInt64Array,
                BigUint64Array,
                MessageEvent: class MessageEvent {
                    constructor(type, init) {
                        this.type = type;
                        this.data = init.data;
                    }
                },
                document: {
                    readyState: "complete",
                    getElementById: () => null,
                    createElement: () => ({ id: "", textContent: "", setAttribute() {} }),
                    head: { appendChild() {} },
                    documentElement: { appendChild() {} },
                    addEventListener() {}
                },
                WebSocket: class FakeWebSocket {
                    static OPEN = 1;
                    constructor(url) {
                        this.url = url;
                        this.readyState = 1;
                        this.binaryType = "blob";
                        fakeWs = this;
                    }
                    addEventListener(type, fn) {
                        listeners[type]?.push(fn);
                    }
                    send(payload) {
                        this.sent = JSON.parse(payload);
                    }
                    close() {}
                },
                location: { reload() {} }
            };
            sandbox.window = {
                __EMBERPROBE_CLION__: {
                    viewId: "mcu-vscode.mainView",
                    wsUrl: `${webviewHost.wsOrigin}/ws/mcu-vscode.mainView?token=${webviewHost.token}`,
                    nonce: "test",
                    state: {}
                },
                addEventListener() {},
                dispatchEvent(ev) {
                    dispatched.push(ev.data);
                }
            };
            vm.runInNewContext(preludeSrc, sandbox, { filename: "prelude.js" });
            assert.strictEqual(fakeWs.binaryType, "arraybuffer", "prelude.js must set ws.binaryType = 'arraybuffer'");

            sandbox.window.acquireVsCodeApi().postMessage({
                type: "exportCsv",
                spectrum: { series: [{ magnitudes: new Float32Array([1, 2]), hold: new Float64Array([2, 3]) }] }
            });
            assert.deepStrictEqual(fakeWs.sent.data.spectrum.series[0], { magnitudes: [1, 2], hold: [2, 3] });

            const packed = encodeViewport({
                revision: 7,
                bounds: { min: 1000, max: 24000 },
                series: [
                    {
                        name: "g_ep_test.wave_sin",
                        item: { name: "g_ep_test.wave_sin", type: "f32" },
                        arr: [
                            { t: 1000, v: 0, valueText: null },
                            { t: 1500, v: -0, valueText: "-0" },
                            { t: 2000, v: NaN, valueText: null },
                            { t: 2500, v: 56.20833, valueText: null },
                            { t: 24000, v: Infinity, valueText: null }
                        ],
                        visibleCount: 5
                    },
                    {
                        name: "g_ep_counter",
                        item: { name: "g_ep_counter", type: "u32" },
                        arr: [],
                        visibleCount: undefined
                    }
                ]
            });
            const rawMessage = { type: "chartViewportResult", ...packed.message, requestId: 42, historyRevision: 1 };
            const framed = encodeWsEnvelope({ kind: "message", data: rawMessage });
            assert.strictEqual(framed.opcode, 0x2, "Messages containing TypedArrays must use binary WS opcode 0x2");
            assert.ok(
                rawMessage.series[0].t instanceof Float64Array,
                "encodeWsEnvelope must not mutate the source message"
            );

            // Also verify plain JSON messages keep text opcode 0x1.
            const textFramed = encodeWsEnvelope({ kind: "message", data: { type: "ping", n: 1 } });
            assert.strictEqual(textFramed.opcode, 0x1, "Plain JSON messages must keep text WS opcode 0x1");

            // Verify 8-byte alignment of header end and every binary entry for zero-copy client TypedArray views.
            const headerByteLen = framed.payload.readUInt32BE(0);
            assert.strictEqual((4 + headerByteLen) % 8, 0, "binary envelope header end must be 8-byte aligned");
            const headerObj = JSON.parse(framed.payload.subarray(4, 4 + headerByteLen).toString("utf8"));
            for (const bin of headerObj.__epBins) {
                assert.strictEqual(bin.offset % 8, 0, `binary chunk ${bin.path.join(".")} must be 8-byte aligned`);
            }

            // Feed exact wire bytes (copied into a standalone ArrayBuffer) through prelude.js.
            const wireBuffer = framed.payload.buffer.slice(
                framed.payload.byteOffset,
                framed.payload.byteOffset + framed.payload.byteLength
            );
            for (const fn of listeners.message) fn({ data: wireBuffer });
            assert.strictEqual(
                dispatched[0].series[0].t.buffer,
                wireBuffer,
                "prelude.js must return zero-copy TypedArray views over aligned binary envelopes"
            );

            // Also test real WebSocket transport sends opcode 0x2 and intact bytes.
            const req = http.request({
                hostname: "127.0.0.1",
                port: webviewHost.port,
                path: `/ws/mcu-vscode.mainView?token=${webviewHost.token}`,
                headers: {
                    Connection: "Upgrade",
                    Upgrade: "websocket",
                    "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
                    "Sec-WebSocket-Version": "13"
                }
            });
            const timer = setTimeout(() => reject(new Error("Binary WebSocket frame timeout")), 4000);
            req.on("error", (err) => {
                clearTimeout(timer);
                reject(err);
            });
            req.on("upgrade", (_res, socket, head) => {
                let buf = Buffer.isBuffer(head) ? Buffer.from(head) : Buffer.alloc(0);
                let sent = false;
                const onData = (chunk) => {
                    buf = Buffer.concat([buf, chunk]);
                    while (buf.length >= 2) {
                        const opcode = buf[0] & 0x0f;
                        let len = buf[1] & 0x7f;
                        let offset = 2;
                        if (len === 126) {
                            if (buf.length < 4) return;
                            len = buf.readUInt16BE(2);
                            offset = 4;
                        } else if (len === 127) {
                            if (buf.length < 10) return;
                            len = Number(buf.readBigUInt64BE(2));
                            offset = 10;
                        }
                        if (buf.length < offset + len) return;
                        const payload = buf.subarray(offset, offset + len);
                        buf = buf.subarray(offset + len);
                        if (opcode === 0x1 && !sent) {
                            const env = JSON.parse(payload.toString("utf8"));
                            if (env.kind === "theme") {
                                sent = true;
                                const view = webviewHost._views.get("mcu-vscode.mainView");
                                view.handle.webview.postMessage(rawMessage).catch((err) => {
                                    clearTimeout(timer);
                                    socket.destroy();
                                    reject(err);
                                });
                            }
                        } else if (opcode === 0x2) {
                            try {
                                const liveAb = payload.buffer.slice(
                                    payload.byteOffset,
                                    payload.byteOffset + payload.byteLength
                                );
                                for (const fn of listeners.message) fn({ data: liveAb });
                                assert.strictEqual(dispatched.length, 2);
                                assert.strictEqual(dispatched[1].series[0].t.buffer, liveAb);
                                const liveDecoded = decodeViewport(dispatched[1].series);
                                assert.strictEqual(liveDecoded.length, 2);
                                assert.strictEqual(liveDecoded[0].arr.length, 5);
                                assert.strictEqual(liveDecoded[0].arr[3].v, 56.20833);
                                assert.ok(Object.is(liveDecoded[0].arr[1].v, -0));
                                assert.ok(Number.isNaN(liveDecoded[0].arr[2].v));
                                assert.strictEqual(liveDecoded[0].arr[4].v, Infinity);
                                clearTimeout(timer);
                                socket.destroy();
                                resolve();
                            } catch (err) {
                                clearTimeout(timer);
                                socket.destroy();
                                reject(err);
                            }
                            return;
                        }
                    }
                };
                socket.on("data", onData);
                onData(Buffer.alloc(0));
            });
            req.end();

            // Verify both synthetic and live-socket decodes produce valid chart series.
            assert.strictEqual(dispatched.length, 1);
            const first = dispatched[0];
            const decoded = decodeViewport(first.series);
            assert.strictEqual(decoded.length, 2);
            assert.strictEqual(decoded[0].name, "g_ep_test.wave_sin");
            assert.strictEqual(decoded[0].visibleCount, 5);
            assert.strictEqual(decoded[0].arr.length, 5);
            assert.strictEqual(decoded[0].arr[0].t, 1000);
            assert.strictEqual(decoded[0].arr[0].v, 0);
            assert.ok(Object.is(decoded[0].arr[1].v, -0), "Should preserve -0 in Float64Array");
            assert.strictEqual(decoded[0].arr[1].valueText, "-0");
            assert.ok(Number.isNaN(decoded[0].arr[2].v), "Should preserve NaN in Float64Array");
            assert.strictEqual(decoded[0].arr[3].v, 56.20833);
            assert.strictEqual(decoded[0].arr[4].v, Infinity);
            assert.strictEqual(decoded[1].name, "g_ep_counter");
            assert.strictEqual(decoded[1].arr.length, 0);
            assert.strictEqual("visibleCount" in decoded[1], false);
        });

        // Verify light and dark CLion theme defaults define readable semantic tokens (including numberForeground)
        // and prelude.js syncs body theme classes and translates JCEF-unmapped resize cursors.
        await scenario("CLion theme defaults and prelude cursor/theme shims work cleanly", () => {
            const { buildThemeCss } = require("../theme-defaults");
            const lightCss = buildThemeCss("light");
            const darkCss = buildThemeCss("dark");
            assert.ok(
                lightCss.includes("--vscode-symbolIcon-numberForeground: #098658;"),
                "Light theme must define a high-contrast symbolIcon-numberForeground"
            );
            assert.ok(
                darkCss.includes("--vscode-symbolIcon-numberForeground: #b5cea8;"),
                "Dark theme must define symbolIcon-numberForeground"
            );
            assert.ok(lightCss.includes("--vscode-testing-iconPassed:"), "Light theme must define testing-iconPassed");
            assert.ok(lightCss.includes("--vscode-charts-yellow:"), "Light theme must define charts-yellow");
            assert.ok(
                lightCss.includes("--vscode-sideBarSectionHeader-background:"),
                "Light theme must define sideBarSectionHeader-background"
            );

            class FakeCSSStyleDeclaration {
                constructor(initial = {}) {
                    this._map = new Map(Object.entries(initial));
                    this._priorities = new Map();
                }
                get cursor() {
                    return this._map.get("cursor") || "";
                }
                set cursor(value) {
                    this._map.set("cursor", String(value));
                }
                getPropertyValue(name) {
                    return this._map.get(String(name).toLowerCase()) || "";
                }
                getPropertyPriority(name) {
                    return this._priorities.get(String(name).toLowerCase()) || "";
                }
                setProperty(name, value, priority = "") {
                    const key = String(name).toLowerCase();
                    this._map.set(key, String(value));
                    this._priorities.set(key, String(priority || ""));
                }
            }
            const bodyClasses = new Set();
            const bodyAttrs = new Map();
            const bodyStyle = new FakeCSSStyleDeclaration();
            const rootStyle = new FakeCSSStyleDeclaration();
            const sheetRule = { style: new FakeCSSStyleDeclaration({ cursor: "ew-resize" }) };
            sheetRule.style._priorities.set("cursor", "important");
            const nestedRule = {
                cssRules: [{ style: new FakeCSSStyleDeclaration({ cursor: "ns-resize" }) }]
            };
            const themeListeners = [];
            const cursorSandbox = {
                console,
                setTimeout,
                clearTimeout,
                CSSStyleDeclaration: FakeCSSStyleDeclaration,
                MessageEvent: class MessageEvent {
                    constructor(type, init) {
                        this.type = type;
                        this.data = init.data;
                    }
                },
                document: {
                    readyState: "complete",
                    body: {
                        style: bodyStyle,
                        setAttribute(name, value) {
                            bodyAttrs.set(name, String(value));
                        },
                        classList: {
                            toggle(name, force) {
                                if (force) bodyClasses.add(name);
                                else bodyClasses.delete(name);
                            }
                        }
                    },
                    documentElement: { style: rootStyle, appendChild() {} },
                    head: { appendChild() {} },
                    styleSheets: [{ cssRules: [sheetRule, nestedRule] }],
                    getElementById: () => ({ textContent: "" }),
                    createElement: () => ({ id: "", textContent: "", setAttribute() {} }),
                    addEventListener() {}
                },
                WebSocket: class FakeWebSocket {
                    static OPEN = 1;
                    constructor() {
                        this.readyState = 1;
                    }
                    addEventListener(type, fn) {
                        if (type === "message") themeListeners.push(fn);
                    }
                    send() {}
                    close() {}
                },
                location: { reload() {} }
            };
            cursorSandbox.window = {
                __EMBERPROBE_CLION__: { viewId: "live", wsUrl: "ws://127.0.0.1:1/ws", themeKind: "light", state: {} },
                addEventListener() {},
                dispatchEvent() {}
            };
            vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "prelude.js"), "utf8"), cursorSandbox, {
                filename: "prelude.js"
            });
            assert.strictEqual(bodyClasses.has("vscode-light"), true);
            assert.strictEqual(bodyClasses.has("vscode-dark"), false);
            assert.strictEqual(sheetRule.style.getPropertyValue("cursor"), "e-resize");
            assert.strictEqual(sheetRule.style.getPropertyPriority("cursor"), "important");
            assert.strictEqual(nestedRule.cssRules[0].style.getPropertyValue("cursor"), "n-resize");

            const canvasStyle = new FakeCSSStyleDeclaration();
            canvasStyle.cursor = "ew-resize";
            assert.strictEqual(canvasStyle.cursor, "e-resize");
            canvasStyle.cursor = "ns-resize";
            assert.strictEqual(canvasStyle.cursor, "n-resize");
            canvasStyle.cursor = "nesw-resize";
            assert.strictEqual(canvasStyle.cursor, "ne-resize");
            canvasStyle.cursor = "nwse-resize";
            assert.strictEqual(canvasStyle.cursor, "nw-resize");
            canvasStyle.cursor = "grab";
            assert.strictEqual(canvasStyle.cursor, "move");
            canvasStyle.cursor = "zoom-in";
            assert.strictEqual(canvasStyle.cursor, "crosshair");
            canvasStyle.cursor = "zoom-out";
            assert.strictEqual(canvasStyle.cursor, "crosshair");
            canvasStyle.cursor = "crosshair";
            assert.strictEqual(canvasStyle.cursor, "crosshair");
            canvasStyle.setProperty("cursor", "row-resize");
            assert.strictEqual(canvasStyle.getPropertyValue("cursor"), "n-resize");

            assert.strictEqual(bodyAttrs.get("data-vscode-theme-kind"), "vscode-light");
            const revBefore = rootStyle.getPropertyValue("--ep-clion-theme-rev");
            const bodyRevBefore = bodyStyle.getPropertyValue("--ep-clion-theme-rev");
            for (const fn of themeListeners)
                fn({ data: JSON.stringify({ kind: "theme", themeKind: "dark", css: darkCss }) });
            assert.strictEqual(bodyClasses.has("vscode-dark"), true);
            assert.strictEqual(bodyClasses.has("vscode-light"), false);
            assert.strictEqual(bodyAttrs.get("data-vscode-theme-kind"), "vscode-dark");
            assert.notStrictEqual(rootStyle.getPropertyValue("--ep-clion-theme-rev"), revBefore);
            assert.notStrictEqual(bodyStyle.getPropertyValue("--ep-clion-theme-rev"), bodyRevBefore);
        });

        await scenario(
            "Queue overflow triggers reload on reconnect and setVisibility tracks active focus",
            async () => {
                const panel = webviewHost.createPanel("overflow-test", "Overflow");
                const focusStates = [];
                panel.onDidChangeViewState(({ webviewPanel }) =>
                    focusStates.push({ visible: webviewPanel.visible, active: webviewPanel.active })
                );
                webviewHost.setVisibility(panel.viewId, true, false);
                webviewHost.setVisibility(panel.viewId, true, true);
                assert.deepStrictEqual(focusStates, [
                    { visible: true, active: false },
                    { visible: true, active: true }
                ]);

                // Flood >256 messages while disconnected so queue drops older messages and marks droppedMessages.
                for (let i = 0; i < 270; i++) {
                    await panel.webview.postMessage({ type: "ping", seq: i });
                }
                const panelWs = await openWsClient(
                    `${webviewHost.wsOrigin}/ws/${panel.viewId}?token=${webviewHost.token}`
                );
                try {
                    const first = await panelWs.nextMessage();
                    assert.strictEqual(first.kind, "theme");
                    const second = await panelWs.nextMessage();
                    assert.strictEqual(
                        second.kind,
                        "reload",
                        "dropped queue overflow must ask webview to reload state"
                    );
                } finally {
                    panelWs.close();
                    panel.dispose();
                }
            }
        );

        // Verify native RFC 6455 WebSocket client handshake and messaging (when available in Node 22+).
        if (typeof globalThis.WebSocket === "function") {
            await new Promise((resolve, reject) => {
                const nativeWs = new globalThis.WebSocket(
                    `${webviewHost.wsOrigin}/ws/mcu-vscode.mainView?token=${webviewHost.token}`
                );
                let sawTheme = false;
                let sawInitSuccess = false;
                const timer = setTimeout(() => {
                    nativeWs.close();
                    reject(
                        new Error(`Native WebSocket timeout (sawTheme=${sawTheme}, sawInitSuccess=${sawInitSuccess})`)
                    );
                }, 4000);
                nativeWs.addEventListener("error", (err) => {
                    clearTimeout(timer);
                    reject(new Error(`Native WebSocket error: ${err?.message || err}`));
                });
                nativeWs.addEventListener("message", (event) => {
                    const env = JSON.parse(String(event.data));
                    if (env.kind === "theme") {
                        sawTheme = true;
                        nativeWs.send(JSON.stringify({ kind: "message", data: { type: "initCheck" } }));
                    } else if (env.kind === "message" && env.data?.type === "initSuccess") {
                        sawInitSuccess = true;
                        clearTimeout(timer);
                        nativeWs.close();
                        assert.ok(sawTheme, "Native WebSocket should receive theme before initSuccess");
                        resolve();
                    }
                });
            });
        }
    } finally {
        ws?.close();
        if (ext) await ext.deactivate();
        for (const sub of context.subscriptions) sub?.dispose?.();
        await webviewHost.stop();
        vscode.__clion.dispose();
        uninstall();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

module.exports = { run };
