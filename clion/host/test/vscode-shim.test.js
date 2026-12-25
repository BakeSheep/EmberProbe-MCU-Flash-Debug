"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");
const { createVscodeShim, createExtensionContext, installVscodeHook } = require("../vscode-shim");
const { scenario } = require("../../../test/helpers/scenario");
const { AgentPermissions, FULL_ACCESS_KEY } = require("../../../src/services/agentPermissions");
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

        await scenario("A failed save cannot activate or later persist an Agent grant", async () => {
            const permissions = new AgentPermissions({
                available: () => true,
                channelEnabled: () => true,
                enableChannel: async () => {},
                storage: m2
            });
            // Force the atomic rename to fail on all platforms.
            fs.renameSync(stateFile, stateFile + ".saved");
            fs.mkdirSync(stateFile);
            await assert.rejects(permissions.setEnabled(true));
            assert.strictEqual(permissions.isAllowed(), false);
            assert.deepStrictEqual(fs.readdirSync(dir).sort(), ["state.json", "state.json.saved"]);
            fs.rmdirSync(stateFile);
            await m2.update("beta", 7);
            assert.strictEqual(new FileMemento(stateFile).get(FULL_ACCESS_KEY), undefined);
            await permissions.setEnabled(true);
            assert.strictEqual(permissions.isAllowed(), true);
            await permissions.setEnabled(false);
            assert.strictEqual(new FileMemento(stateFile).get(FULL_ACCESS_KEY), false);
        });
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

    await scenario("RPC preserves multibyte file names across arbitrary stdin chunks", () => {
        const params = { path: "项目/调试🚀.elf" };
        const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "ping", params }) + "\n");
        for (const byte of bytes) bToA.write(Buffer.from([byte]));
        assert.deepStrictEqual(seen.at(-1), params);
    });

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
                    qp.items = [
                        { label: "More...", toggle: true },
                        { label: "Target B", id: "b" }
                    ];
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

async function testExtensionContextMembers() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-ctx-"));
    const storageDir = path.join(tmpDir, "workspace-data");
    const globalStorageDir = path.join(tmpDir, "global-data");
    try {
        const ctxIsolated = createExtensionContext({
            extensionPath: REPO_ROOT,
            storageDir,
            globalStorageDir
        });
        assert.strictEqual(
            ctxIsolated.asAbsolutePath("resources/openocd-win32-x64.tar.gz"),
            path.join(path.resolve(REPO_ROOT), "resources", "openocd-win32-x64.tar.gz")
        );
        assert.strictEqual(ctxIsolated.globalStorageUri.fsPath, path.resolve(globalStorageDir));
        assert.strictEqual(ctxIsolated.globalStoragePath, path.resolve(globalStorageDir));
        assert.strictEqual(ctxIsolated.storageUri.fsPath, path.join(path.resolve(storageDir), "workspace-storage"));
        assert.strictEqual(ctxIsolated.storagePath, path.join(path.resolve(storageDir), "workspace-storage"));
        assert.strictEqual(ctxIsolated.logUri.fsPath, path.join(path.resolve(storageDir), "logs"));
        assert.strictEqual(ctxIsolated.extensionMode, 1);
        assert.ok(ctxIsolated.extension.id, "extension.id should be populated");
        assert.strictEqual(ctxIsolated.extension.extensionPath, path.resolve(REPO_ROOT));
        assert.strictEqual(ctxIsolated.extension.extensionUri.fsPath, path.resolve(REPO_ROOT));

        await ctxIsolated.workspaceState.update("wsKey", "wsVal");
        await ctxIsolated.globalState.update("gsKey", "gsVal");
        assert.ok(fs.existsSync(path.join(storageDir, "workspaceState.json")));
        assert.ok(fs.existsSync(path.join(globalStorageDir, "globalState.json")));
        assert.ok(!fs.existsSync(path.join(storageDir, "globalState.json")));

        const ctxDefault = createExtensionContext({ extensionPath: REPO_ROOT, storageDir });
        assert.strictEqual(ctxDefault.globalStorageUri.fsPath, path.resolve(storageDir));
        assert.strictEqual(ctxDefault.globalStoragePath, path.resolve(storageDir));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

async function testBundledOpenOcdIgnoresOpenOcdScripts() {
    const installer = require(path.join(REPO_ROOT, "src", "openocdInstaller.js"));
    const checker = require(path.join(REPO_ROOT, "src", "openocdChecker.js"));
    const { resolveOpenOcdLaunch } = require(path.join(REPO_ROOT, "src", "hardware", "openocdLaunch.js"));
    const { checkAdapterCapability } = require(path.join(REPO_ROOT, "src", "hardware", "probePreflight.js"));

    const plat = installer.platformKey();
    const archivePath = plat ? path.join(REPO_ROOT, "resources", `openocd-${plat}.tar.gz`) : "";
    if (!plat || !fs.existsSync(archivePath)) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-openocd-"));
    const fakeScripts = path.join(tmpDir, "bad-scripts");
    fs.mkdirSync(path.join(fakeScripts, "interface"), { recursive: true });
    fs.mkdirSync(path.join(fakeScripts, "target"), { recursive: true });
    fs.writeFileSync(path.join(fakeScripts, "interface", "stlink.cfg"), "invalid_command_from_esp_idf 1 2 3\n");
    fs.writeFileSync(path.join(fakeScripts, "target", "stm32f4x.cfg"), "# dummy target\n");

    const hadOpenOcdScripts = Object.prototype.hasOwnProperty.call(process.env, "OPENOCD_SCRIPTS");
    const prevOpenOcdScripts = process.env.OPENOCD_SCRIPTS;
    process.env.OPENOCD_SCRIPTS = fakeScripts;

    const context = createExtensionContext({
        extensionPath: REPO_ROOT,
        storageDir: path.join(tmpDir, "ws"),
        globalStorageDir: path.join(tmpDir, "global")
    });

    try {
        assert.strictEqual(checker.shouldUseBundledDefault("openocd", context), true);
        const probed = await checker.probeDefaultOpenOcd("openocd", context);
        assert.ok(probed, "probeDefaultOpenOcd should return a result when bundled archive exists");
        assert.strictEqual(probed.found, true, `Expected bundled OpenOCD found: ${probed.error || ""}`);
        assert.strictEqual(probed.bundled, true, "Expected probed.bundled === true");
        assert.strictEqual(probed.compatible, true, `Expected bundled OpenOCD compatible: ${probed.version}`);

        const launch = resolveOpenOcdLaunch(probed.path, "stlink.cfg", "stm32f4x.cfg");
        assert.notStrictEqual(
            path.resolve(launch.scriptsRoot).toLowerCase(),
            path.resolve(fakeScripts).toLowerCase(),
            "Bundled OpenOCD must ignore process.env.OPENOCD_SCRIPTS"
        );
        assert.ok(
            path.resolve(launch.scriptsRoot).toLowerCase().startsWith(path.resolve(tmpDir, "global").toLowerCase()),
            `Expected bundled scriptsRoot under globalStorageDir, got ${launch.scriptsRoot}`
        );

        const cap = await checkAdapterCapability(launch);
        assert.ok(cap.adapterFamily, `Expected valid adapterFamily, got ${JSON.stringify(cap)}`);
    } finally {
        if (hadOpenOcdScripts) process.env.OPENOCD_SCRIPTS = prevOpenOcdScripts;
        else delete process.env.OPENOCD_SCRIPTS;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

async function testDeploymentPreview() {
    const { deploymentAvailable, previewDeployment } = require("../../../src/services/deploymentPreview");
    const { t } = require("../../../src/i18n");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-clion-plan-"));
    const selections = [0, 1, null];
    const dialogs = [];
    const vscode = createVscodeShim({
        workspaceFolders: [root],
        isTrusted: true,
        rpc: {
            async request(method, params) {
                if (method === "ui.showQuickPick") return selections.shift();
                if (method === "ui.showMessage") dialogs.push(params);
            }
        }
    });
    const host = { _t: t.bind(null, "en"), _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0] }) };
    try {
        const roles = ["application", "bootloader"];
        const profile = {
            id: "board",
            partitions: roles.map((role, i) => ({ id: role, kind: "flash", role, address: i * 8, size: 8 })),
            images: roles.map((role, i) => ({ id: role, role, partition: role, file: role + ".bin", address: i * 8 }))
        };
        for (const image of profile.images) fs.writeFileSync(path.join(root, image.file), "data");
        assert(await deploymentAvailable(host, vscode));
        fs.mkdirSync(path.join(root, ".vscode"));
        const config = path.join(root, ".vscode", "emberprobe.json");
        const before = JSON.stringify({ schemaVersion: 1, profiles: [profile] });
        fs.writeFileSync(config, before);
        assert(await previewDeployment(host, vscode));
        assert(await previewDeployment(host, vscode));
        assert.strictEqual(await previewDeployment(host, vscode), null);
        assert.strictEqual(dialogs.length, 2);
        assert(dialogs[0].modal);
        assert.match(dialogs[0].detail, /application.bin/);
        assert.doesNotMatch(dialogs[0].detail, /bootloader.bin/);
        assert.match(dialogs[1].detail, /bootloader.bin/);
        assert.strictEqual(fs.readFileSync(config, "utf8"), before);
    } finally {
        vscode.__clion.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

async function run() {
    await scenario("CLion preserves application-only, full preview and cancel choices", testDeploymentPreview);
    await testFileMemento();
    await testRpcBidirectional();
    await testThemeDefaults();
    await testExtensionContextMembers();
    await testExtensionActivationAndConfig();
    await testExpandableQuickPickAndTimeouts();
    await testBundledOpenOcdIgnoresOpenOcdScripts();
}

module.exports = { run };
