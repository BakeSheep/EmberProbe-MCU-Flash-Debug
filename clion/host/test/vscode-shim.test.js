"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");
const { createVscodeShim, createExtensionContext, installVscodeHook } = require("../vscode-shim");
const { FileMemento } = require("../state-store");
const { RpcConnection } = require("../rpc");
const { buildThemeCss } = require("../theme-defaults");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

async function testFileMemento() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-memento-"));
    try {
        const stateFile = path.join(dir, "state.json");
        const m1 = new FileMemento(stateFile);
        await m1.update("alpha", { nested: [1, 2, 3] });
        await m1.update("beta", 42);
        assert.deepStrictEqual(m1.keys().sort(), ["alpha", "beta"]);
        assert.deepStrictEqual(m1.get("alpha"), { nested: [1, 2, 3] });
        await m1.update("beta", undefined);

        const m2 = new FileMemento(stateFile);
        assert.deepStrictEqual(m2.keys(), ["alpha"]);
        assert.strictEqual(m2.get("beta", "fallback"), "fallback");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function testRpcBidirectional() {
    const aToB = new PassThrough();
    const bToA = new PassThrough();
    const client = new RpcConnection(bToA, aToB);
    const server = new RpcConnection(aToB, bToA);

    const seen = [];
    client.onNotification("ping", (params) => seen.push(params));
    server.onRequest("add", ({ a, b }) => a + b);
    server.onRequest("fail", () => {
        throw Object.assign(new Error("boom"), { code: -32010 });
    });

    const sum = await client.request("add", { a: 19, b: 23 });
    assert.strictEqual(sum, 42);
    await assert.rejects(() => client.request("fail"), /boom/);
    server.notify("ping", { ok: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(seen, [{ ok: true }]);

    client.close();
    server.close();
}

async function testThemeDefaults() {
    const darkCss = buildThemeCss("dark", { "editor.background": "#1e1f22" }, REPO_ROOT);
    assert.ok(darkCss.includes("color-scheme: dark;"));
    assert.ok(darkCss.includes("--vscode-editor-background: #1e1f22;"));
    const lightCss = buildThemeCss("light", {}, REPO_ROOT);
    assert.ok(lightCss.includes("color-scheme: light;"));
    assert.ok(lightCss.includes("--vscode-sideBar-background:"));
}

async function testExtensionActivationAndConfig() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-clion-shim-"));
    const storageDir = path.join(tmpDir, "storage");
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "app.elf"), "stub");

    const vscode = createVscodeShim({
        extensionPath: REPO_ROOT,
        workspaceFolders: [workspaceDir],
        isTrusted: true,
        language: "zh-cn",
        appName: "CLion"
    });
    const uninstall = installVscodeHook(vscode);
    const context = createExtensionContext({ extensionPath: REPO_ROOT, storageDir });

    let ext;
    try {
        // Verify package.json defaults are loaded accurately (samplingArchiveMaxMiB is 4096 in v0.9.6+).
        const cfg = vscode.workspace.getConfiguration("emberprobe");
        assert.strictEqual(cfg.get("samplingArchiveMaxMiB"), 4096);
        assert.strictEqual(cfg.get("backend"), "openocd");
        assert.strictEqual(cfg.inspect("samplingArchiveMaxMiB").defaultValue, 4096);
        assert.strictEqual(cfg.inspect("samplingArchiveMaxMiB").workspaceValue, undefined);

        const found = await vscode.workspace.findFiles("**/*.elf");
        assert.strictEqual(found.length, 1);
        assert.strictEqual(path.basename(found[0].fsPath), "app.elf");

        // Load real src/extension.js with zero modifications to src/.
        delete require.cache[require.resolve(path.join(REPO_ROOT, "src", "extension.js"))];
        ext = require(path.join(REPO_ROOT, "src", "extension.js"));
        await ext.activate(context);

        const providers = vscode.__clion.getWebviewViewProviders();
        assert.ok(providers.has("mcu-vscode.mainView"), "mainView provider should be registered");
        assert.ok(providers.has("emberprobe.rttTerminal"), "rttTerminal provider should be registered");

        const cmds = vscode.__clion.getRegisteredCommands();
        assert.ok(cmds.includes("mcu-vscode.folderDownload"), "folderDownload command should be registered");
        assert.ok(cmds.includes("mcu-vscode.openLiveWatch"), "openLiveWatch command should be registered");
        assert.ok(cmds.includes("mcu-vscode.checkOpenOcd"), "checkOpenOcd command should be registered");
    } finally {
        if (ext) await ext.deactivate();
        for (const sub of context.subscriptions) sub?.dispose?.();
        vscode.__clion.dispose();
        uninstall();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

async function testExpandableQuickPickAndTimeouts() {
    const calls = [];
    const pickResponses = [0];
    const fakeRpc = {
        notify() {},
        async request(method, params, timeoutMs) {
            calls.push({ method, params, timeoutMs });
            if (method === "ui.showQuickPick") {
                return pickResponses.length ? pickResponses.shift() : null;
            }
            if (method === "ui.showOpenDialog") {
                return ["/tmp/test.elf"];
            }
            return undefined;
        }
    };

    const vscode = createVscodeShim({
        extensionPath: REPO_ROOT,
        workspaceFolders: [os.tmpdir()],
        rpc: fakeRpc
    });

    try {
        await vscode.window.showQuickPick([{ label: "a" }]);
        await vscode.window.showOpenDialog({ canSelectFiles: true });
        assert.strictEqual(calls[0].method, "ui.showQuickPick");
        assert.strictEqual(calls[0].timeoutMs, 0, "showQuickPick should disable RPC timeout");
        assert.strictEqual(calls[1].method, "ui.showOpenDialog");
        assert.strictEqual(calls[1].timeoutMs, 0, "showOpenDialog should disable RPC timeout");

        // Test expandable createQuickPick: first accept toggles items and keeps picker open.
        pickResponses.push(0, 1);
        const qp = vscode.window.createQuickPick();
        qp.items = [{ label: "More...", toggle: true }];
        let hideCount = 0;
        let acceptCount = 0;
        const resolved = await new Promise((resolve) => {
            qp.onDidAccept(() => {
                acceptCount += 1;
                const active = qp.selectedItems[0];
                if (active.toggle) {
                    qp.items = [{ label: "More...", toggle: true }, { label: "Target B", id: "b" }];
                    return;
                }
                qp.hide();
                resolve(active);
            });
            qp.onDidHide(() => {
                hideCount += 1;
            });
            qp.show();
        });
        qp.dispose();
        assert.strictEqual(acceptCount, 2, "Expected two accepts (toggle then select)");
        assert.strictEqual(hideCount, 1, "Picker should fire onDidHide only once after explicit hide()");
        assert.strictEqual(resolved.id, "b");
    } finally {
        vscode.__clion.dispose();
    }
}

async function run() {
    await testFileMemento();
    await testRpcBidirectional();
    await testThemeDefaults();
    await testExtensionActivationAndConfig();
    await testExpandableQuickPickAndTimeouts();
}

module.exports = { run };
