"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { WebviewHostManager, encodeWsFrame } = require("../http-bridge");
const { createVscodeShim, createExtensionContext, installVscodeHook } = require("../vscode-shim");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

function httpGet(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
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

async function waitForViewHtml(url, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const res = await httpGet(url);
        if (res.status === 200 && res.body.includes("prelude.js") && res.body.includes("/assets/")) return res;
        await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`Timed out waiting for externalized HTML at ${url}`);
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

    const webviewHost = new WebviewHostManager({ extensionRoot: REPO_ROOT, rpc: fakeRpc, themeKind: "dark" });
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

    let ext;
    let ws;
    try {
        delete require.cache[require.resolve(path.join(REPO_ROOT, "src", "extension.js"))];
        ext = require(path.join(REPO_ROOT, "src", "extension.js"));
        await ext.activate(context);

        // Auth & 404 guards.
        const badToken = await httpGet(`${webviewHost.origin}/views/mcu-vscode.mainView?token=wrong`);
        assert.strictEqual(badToken.status, 403);
        const missing = await httpGet(`${webviewHost.origin}/nope?token=${webviewHost.token}`);
        assert.strictEqual(missing.status, 404);

        // Verify sidebar and RTT panel render externalized assets with matching CSP nonces.
        const sidebarRes = await waitForViewHtml(webviewHost.viewUrl("mcu-vscode.mainView"));
        assert.ok(sidebarRes.body.includes("clion-theme-vars"));
        assert.ok(sidebarRes.body.includes("ws://127.0.0.1:"));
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
        await new Promise((resolve) => setTimeout(resolve, 60));
        const sidebarView = webviewHost._views.get("mcu-vscode.mainView");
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
        const flushed = await ws.nextMessage();
        assert.strictEqual(flushed.kind, "message");
        assert.strictEqual(flushed.data.type, "svdStatus");
        assert.strictEqual(flushed.data.state, "configured");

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
                    reject(new Error(`Native WebSocket timeout (sawTheme=${sawTheme}, sawInitSuccess=${sawInitSuccess})`));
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
