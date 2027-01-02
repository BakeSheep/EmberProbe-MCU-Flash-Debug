"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");
const { createVscodeShim, createExtensionContext, installVscodeHook } = require("../vscode-shim");
const { scenario } = require("../../../test/helpers/scenario");
const { AgentPermissions, FULL_ACCESS_KEY } = require("../../../src/services/agentPermissions");
const { FakeClock } = require("../../../test/helpers/fake-clock");
const { FileMemento } = require("../state-store");
const { RpcConnection } = require("../rpc");
const { buildThemeCss } = require("../theme-defaults");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

async function testFileMemento() {
    await scenario("Resolve nested project roots consistently with explicit MCP contexts", () => {
        const child = path.join(REPO_ROOT, "clion");
        const shim = createVscodeShim({ workspaceFolders: [REPO_ROOT, child] });
        assert.equal(shim.workspace.getWorkspaceFolder(shim.Uri.file(path.join(child, "a.elf"))).index, 1);
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-memento-"));
    try {
        await scenario("Independent projects merge shared keys and observe other hosts' updates", async () => {
            const project = (id) =>
                createExtensionContext({
                    extensionPath: REPO_ROOT,
                    storageDir: path.join(dir, id),
                    globalStorageDir: dir
                });
            const a = project("a");
            const b = project("b");
            await a.workspaceState.update("local", "a");
            await b.workspaceState.update("local", "b");
            assert.strictEqual(project("a").workspaceState.get("local"), "a");
            assert.strictEqual(b.workspaceState.get("local"), "b");
            assert.strictEqual(a.globalState.get("local"), undefined);
            await a.globalState.update("emberprobe.svd.bindings.v1", { a: "hash" });
            await b.globalState.update("background", false);
            assert.deepEqual(b.globalState.get("emberprobe.svd.bindings.v1"), { a: "hash" });
            assert.equal(a.globalState.get("background"), false);
            const file = path.join(dir, "globalState.json");
            const { execFile } = require("child_process");
            const run = require("util").promisify(execFile);
            await Promise.all(
                ["x", "y", "z"].map((id) =>
                    run(process.execPath, [
                        "-e",
                        `
                const store = new (require(process.argv[1]).FileMemento)(process.argv[2], true);
                (async () => {
                    for (let i = 0; i < 20; i++) await store.update(process.argv[3] + i, i);
                })().catch((error) => { console.error(error); process.exitCode = 1; });
            `,
                        require.resolve("../state-store"),
                        file,
                        id
                    ])
                )
            );
            assert.equal(project("a").globalState.keys().length, 62);
            fs.mkdirSync(file + ".lock");
            fs.writeFileSync(path.join(file + ".lock", "2147483647-dead"), "");
            await b.globalState.update("background", undefined);
            assert.equal(fs.existsSync(file + ".lock"), false);
            assert.equal(a.globalState.get("background"), undefined);
            await scenario("Waiting for a writer cannot reverse two language changes in one project", async () => {
                const lock = file + ".lock";
                const marker = path.join(lock, process.pid + "-abc");
                fs.mkdirSync(lock);
                fs.writeFileSync(marker, "");
                const clock = new FakeClock();
                const writer = new FileMemento(file, true, clock);
                const earlier = writer.update("emberprobe.lang", "en");
                assert.ok(fs.existsSync(marker));
                fs.unlinkSync(marker);
                fs.rmdirSync(lock);
                await assert.rejects(
                    writer.update("bad", () => {}),
                    { name: "DataCloneError" }
                );
                const later = writer.update("emberprobe.lang", "zh");
                let flushed = false;
                const flush = writer.flush().then(() => (flushed = true));
                await clock.advance(0);
                assert.equal(flushed, false);
                assert.equal(b.globalState.get("emberprobe.lang"), undefined);
                await clock.advance(10);
                await flush;
                assert.strictEqual(b.globalState.get("emberprobe.lang"), "zh");
                await Promise.all([earlier, later]);
            });
            await scenario("Exhausted lock retries leave the owner and other values intact", async () => {
                const clock = new FakeClock();
                const writer = new FileMemento(file, true, clock);
                const lock = file + ".lock";
                const marker = path.join(lock, process.pid + "-abc");
                fs.mkdirSync(lock);
                fs.writeFileSync(marker, "");
                const failure = assert.rejects(writer.update("blocked", true), /Shared state is busy/);
                await clock.advance(2000);
                await failure;
                assert.deepEqual(fs.readdirSync(lock), [path.basename(marker)]);
                assert.equal(writer.get("blocked"), undefined);
                fs.unlinkSync(marker);
                fs.rmdirSync(lock);
                await writer.update("recovered", 1);
                assert.equal(b.globalState.get("recovered"), 1);
            });
            fs.writeFileSync(file, "broken");
            await assert.rejects(a.globalState.update("new", 1));
            assert.equal(fs.readFileSync(file, "utf8"), "broken");
            fs.unlinkSync(file);
            await a.globalState.update("recovered", 2);
            assert.deepStrictEqual(b.globalState.toJSON(), { recovered: 2 });
            fs.unlinkSync(file);
            for (const id of ["a", "b"]) fs.rmSync(path.join(dir, id), { recursive: true, force: true });
        });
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
    const darkCss = buildThemeCss("dark", { "editor.background": "#1e1f22" });
    assert.ok(darkCss.includes("color-scheme: dark;"));
    assert.ok(darkCss.includes("--vscode-editor-background: #1e1f22;"));
    const lightCss = buildThemeCss("light");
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
    assert.strictEqual(vscode.env.uriScheme, "clion");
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

        await scenario(
            "Multi-pick showQuickPick preserves item payloads across selection and cancellation",
            async () => {
                const items = [
                    { name: "_ZN3app5speedE", label: "app::speed", detail: "_ZN3app5speedE" },
                    { name: "other", label: "other" },
                    { name: "third", label: "third" }
                ];
                pickResponses.push(null, [2, 0]);
                const cancelled = await vscode.window.showQuickPick(items, { canPickMany: true, matchOnDetail: true });
                assert.strictEqual(cancelled, undefined);
                const { params } = calls.at(-1);
                assert.equal(params.canPickMany, true);
                assert.equal(params.items[0].label, "app::speed");
                assert.equal(params.items[1].label, "other");
                const selected = await vscode.window.showQuickPick(items, { canPickMany: true, matchOnDetail: true });
                assert.deepStrictEqual(
                    selected.map((item) => item.name),
                    ["third", "_ZN3app5speedE"]
                );
            }
        );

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

async function testDeploymentGlobalTrustAndController() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-clion-dep-"));
    const storageDir = path.join(tmpDir, "storage");
    const workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(path.join(workspaceDir, ".vscode"), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, "build"), { recursive: true });

    const { buildStldrFixture, writeLoadableElf } = require(
        path.join(REPO_ROOT, "test", "helpers", "stldr-fixture.js")
    );
    const crypto = require("crypto");

    const stldrBytes = buildStldrFixture({ name: "CLION_QSPI_16M", base: 0x90000000, size: 0x01000000 });
    const stldrSha = crypto.createHash("sha256").update(stldrBytes).digest("hex");
    fs.writeFileSync(path.join(workspaceDir, "external.stldr"), stldrBytes);
    writeLoadableElf(path.join(workspaceDir, "build", "app.elf"), [
        { address: 0x90000000, data: Buffer.from([0x10, 0x20, 0x30, 0x40]) }
    ]);
    fs.writeFileSync(
        path.join(workspaceDir, ".vscode", "emberprobe.json"),
        JSON.stringify(
            {
                schemaVersion: 1,
                profiles: [
                    {
                        id: "qspi-app",
                        name: "QSPI App",
                        mode: "external",
                        externalLoader: { file: "external.stldr", sha256: stldrSha.toUpperCase() },
                        application: { file: "build/app.elf" },
                        debug: { strategy: "deployThenReset" }
                    }
                ]
            },
            null,
            2
        )
    );

    const notifications = [];
    const fakeRpc = {
        notify(method, params) {
            notifications.push({ method, params });
        },
        async request() {
            return null;
        }
    };
    const vscode = createVscodeShim({
        extensionPath: REPO_ROOT,
        workspaceFolders: [workspaceDir],
        isTrusted: true,
        language: "zh-cn",
        appName: "CLion",
        rpc: fakeRpc
    });
    const context = createExtensionContext({ extensionPath: REPO_ROOT, storageDir });
    const { findTrustMatch, saveTrustEntry } = require(path.join(REPO_ROOT, "src", "deployment", "trustStore.js"));
    const { readStldrFile } = require(path.join(REPO_ROOT, "src", "deployment", "stldr.js"));
    const { DeploymentController } = require(path.join(REPO_ROOT, "src", "services", "deploymentController.js"));

    try {
        const loaded = await readStldrFile(workspaceDir, "external.stldr", stldrSha);
        // Workspace-scoped setting must NOT grant trust.
        await vscode.workspace
            .getConfiguration("emberprobe")
            .update(
                "trustedExternalFlash",
                [{ sha256: loaded.sha256, base: loaded.info.base, size: loaded.info.size }],
                vscode.ConfigurationTarget.Workspace
            );
        assert.strictEqual(findTrustMatch(vscode, loaded.info, loaded.sha256).trusted, false);

        // Saving via saveTrustEntry writes to ConfigurationTarget.Global and notifies CLion with scope "global".
        await saveTrustEntry(vscode, {
            name: loaded.info.name,
            sha256: loaded.sha256,
            base: loaded.info.base,
            size: loaded.info.size
        });
        assert.strictEqual(findTrustMatch(vscode, loaded.info, loaded.sha256).trusted, true);
        assert.ok(
            notifications.some(
                (n) =>
                    n.method === "settings.updated" &&
                    n.params.key === "emberprobe.trustedExternalFlash" &&
                    n.params.scope === "global"
            )
        );

        const controller = new DeploymentController(
            {
                _context: context,
                _t: (k) => k,
                _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0], cwd: workspaceDir })
            },
            { vscode }
        );
        try {
            const state = await controller.getState();
            assert.strictEqual(state.hasConfig, true);
            assert.strictEqual(state.activeProfileId, "qspi-app");
            assert.strictEqual(state.profiles[0].loaderTrusted, true);
            const dbg = await controller.resolveDebugLaunch({}, vscode.workspace.workspaceFolders[0]);
            assert.strictEqual(dbg.strategy, "deployThenReset");
            assert.ok(dbg.symbolsElf.endsWith("app.elf"));
        } finally {
            controller.dispose();
        }
    } finally {
        vscode.__clion.dispose();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

async function testIdeInteractions() {
    await scenario("Output preserves terminal startup writes, channel isolation and focus", () => {
        const messages = [];
        const vscode = createVscodeShim({ rpc: { notify: (method, params) => messages.push([method, params]) } });
        const writes = new vscode.EventEmitter();
        let closed = 0;
        const terminal = vscode.window.createTerminal({
            pty: { onDidWrite: writes.event, open: () => writes.fire("开始"), close: () => closed++ }
        });
        terminal.show(true);
        const output = vscode.window.createOutputChannel("Diagnostics");
        output.clear();
        output.appendLine("ready");
        output.show();
        terminal.hide();
        assert.strictEqual(closed, 0);
        terminal.dispose();
        terminal.dispose();
        writes.fire("later");
        assert.strictEqual(closed, 1);
        assert.deepStrictEqual(messages, [
            ["ui.outputAppend", { channel: "EmberProbe", text: "开始" }],
            ["ui.outputShow", { channel: "EmberProbe", preserveFocus: true }],
            ["ui.outputClear", { channel: "Diagnostics" }],
            ["ui.outputAppend", { channel: "Diagnostics", text: "ready\n" }],
            ["ui.outputShow", { channel: "Diagnostics", preserveFocus: false }]
        ]);
        vscode.__clion.dispose();
    });

    await scenario("Validation retries preserve ordinary input, never echo passwords and respect cancel", async () => {
        const attempts = [];
        const answers = ["300", "2", "secret", null];
        const rpc = {
            request(method, params, timeout) {
                assert.strictEqual(method, "ui.showInputBox");
                assert.strictEqual(timeout, 0);
                attempts.push(params);
                return answers.shift();
            }
        };
        const vscode = createVscodeShim({ rpc });
        const validateInput = async (text) => (text === "2" ? null : "Invalid channel");
        assert.strictEqual(await vscode.window.showInputBox({ validateInput }), "2");
        assert.strictEqual(attempts[1].validation, "Invalid channel");
        assert.strictEqual(attempts[1].value, "300");
        assert.strictEqual(await vscode.window.showInputBox({ password: true, validateInput }), undefined);
        assert.strictEqual(attempts[3].value, "");
        vscode.__clion.dispose();
    });

    await scenario("RTT channel selections retain picked flags, custom entry and item identity", async () => {
        const items = [{ label: "0" }, { label: "3", picked: true }, { label: "Other", alwaysShow: true }];
        let request;
        const rpc = {
            request(method, params) {
                request = params;
                return [1, 2];
            }
        };
        const vscode = createVscodeShim({ rpc });
        const result = await vscode.window.showQuickPick(items, { canPickMany: true, activeItem: items[1] });
        assert.strictEqual(request.items[1].picked, true);
        assert.strictEqual(request.items[2].alwaysShow, true);
        assert.strictEqual(request.activeIndex, 1);
        assert.strictEqual(result[0], items[1]);
        assert.strictEqual(result[1], items[2]);
        vscode.__clion.dispose();
    });

    await scenario("Progress cancellation is scoped, idempotent and cleaned up on failure", async () => {
        const input = new PassThrough();
        const output = new PassThrough();
        const rpc = new RpcConnection(input, output);
        const ide = new RpcConnection(output, input);
        const vscode = createVscodeShim({ rpc });
        const updates = [];
        const ended = [];
        ide.onNotification("ui.progressStart", (params) => updates.push(params));
        ide.onNotification("ui.progressReport", (params) => updates.push(params));
        ide.onNotification("ui.progressEnd", ({ id }) => ended.push(id));
        const cancel = (id) => ide.notify("ui.cancelProgress", { id });
        let fired = 0;
        await vscode.window.withProgress({ cancellable: true }, async (progress, first) => {
            first.onCancellationRequested(() => fired++);
            const id = updates[0].id;
            progress.report({ id: "wrong", increment: 10, message: "Loading" });
            assert.deepStrictEqual(updates[1], { id, increment: 10, message: "Loading" });
            await assert.rejects(
                vscode.window.withProgress({ cancellable: false }, (_, second) => {
                    cancel(updates[2].id);
                    assert.strictEqual(first.isCancellationRequested, false);
                    cancel(id);
                    cancel(id);
                    assert.strictEqual(first.isCancellationRequested, true);
                    assert.strictEqual(second.isCancellationRequested, false);
                    throw new Error("test failure");
                }),
                /test failure/
            );
        });
        cancel(updates[0].id);
        assert.strictEqual(fired, 1);
        assert.deepStrictEqual(ended, [updates[2].id, updates[0].id]);
        vscode.__clion.dispose();
        ide.close();
        rpc.close();
    });
}

async function testPersistentConfigurationStores() {
    await scenario("Concurrent loader changes never restore revoked trust or drop another grant", async () => {
        const {
            saveTrustEntry,
            revokeTrustedLoader,
            listTrustedLoaders
        } = require("../../../src/deployment/trustStore");
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "ep-shared-trust-"));
        const file = path.join(root, "globalConfig.json");
        const clock = new FakeClock();
        const project = () => createVscodeShim({ globalConfigStore: new FileMemento(file, true, clock) });
        const first = project();
        const second = project();
        const loader = (id) => ({ sha256: id.repeat(64), base: 0x90000000, size: 4096 });
        const contend = async (delayed, immediate) => {
            const lock = file + ".lock";
            const marker = path.join(lock, process.pid + "-abc");
            fs.mkdirSync(lock);
            fs.writeFileSync(marker, "");
            const waiting = delayed();
            await clock.advance(0);
            assert.ok(clock.tasks.size);
            fs.unlinkSync(marker);
            fs.rmdirSync(lock);
            assert.equal(await immediate(), true);
            await clock.advance(10);
            assert.equal(await waiting, true);
        };
        try {
            await saveTrustEntry(first, loader("a"));
            await contend(
                () => saveTrustEntry(second, loader("b")),
                () => revokeTrustedLoader(first, loader("a").sha256)
            );
            assert.deepStrictEqual(listTrustedLoaders(first), [loader("b")]);
            await contend(
                () => revokeTrustedLoader(second, loader("b").sha256),
                () => saveTrustEntry(first, loader("c"))
            );
            assert.deepStrictEqual(listTrustedLoaders(second), [loader("c")]);
            assert.equal(await revokeTrustedLoader(first, loader("b").sha256), false);
            const config = first.workspace.getConfiguration("emberprobe");
            await assert.rejects(
                config.updateGlobalValue("trustedExternalFlash", async () => []),
                /synchronous/
            );
            assert.deepStrictEqual(listTrustedLoaders(second), [loader("c")]);
            fs.writeFileSync(file, "broken");
            await assert.rejects(saveTrustEntry(second, loader("a")));
            assert.equal(fs.readFileSync(file, "utf8"), "broken");
        } finally {
            await first.__clion.dispose();
            await second.__clion.dispose();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
    await scenario("Configuration updates persist across restarts and share global settings", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-clion-cfg-"));
        const wsFile = path.join(tmpDir, "workspaceConfig.json");
        const globalFile = path.join(tmpDir, "globalConfig.json");
        const first = createVscodeShim({
            extensionPath: REPO_ROOT,
            workspaceConfigStore: new FileMemento(wsFile),
            globalConfigStore: new FileMemento(globalFile, true)
        });
        const peer = createVscodeShim({
            extensionPath: REPO_ROOT,
            workspaceConfigStore: new FileMemento(path.join(tmpDir, "otherWorkspaceConfig.json")),
            globalConfigStore: new FileMemento(globalFile, true)
        });
        try {
            const cfg = first.workspace.getConfiguration("emberprobe");
            await cfg.update("adapterSpeedKhz", 8000, first.ConfigurationTarget.Workspace);
            await cfg.update("openocdPath", "/opt/openocd/bin/openocd", first.ConfigurationTarget.Global);
            assert.strictEqual(
                peer.workspace.getConfiguration("emberprobe").get("openocdPath"),
                "/opt/openocd/bin/openocd"
            );
            assert.strictEqual(
                peer.workspace.getConfiguration("emberprobe").inspect("adapterSpeedKhz").workspaceValue,
                undefined
            );
        } finally {
            first.__clion.dispose();
            peer.__clion.dispose();
        }

        const restarted = createVscodeShim({
            extensionPath: REPO_ROOT,
            workspaceConfigStore: new FileMemento(wsFile),
            globalConfigStore: new FileMemento(globalFile, true)
        });
        try {
            const cfg = restarted.workspace.getConfiguration("emberprobe");
            assert.strictEqual(cfg.get("adapterSpeedKhz"), 8000);
            assert.strictEqual(cfg.inspect("adapterSpeedKhz").workspaceValue, 8000);
            assert.strictEqual(cfg.get("openocdPath"), "/opt/openocd/bin/openocd");
            assert.strictEqual(cfg.inspect("openocdPath").globalValue, "/opt/openocd/bin/openocd");
            await cfg.update("adapterSpeedKhz", undefined, restarted.ConfigurationTarget.Workspace);
            assert.strictEqual(cfg.inspect("adapterSpeedKhz").workspaceValue, undefined);

            // ConfigurationTarget.WorkspaceFolder round-trips through inspect/update.
            await cfg.update("adapterSpeedKhz", 4000, restarted.ConfigurationTarget.WorkspaceFolder);
            assert.strictEqual(cfg.inspect("adapterSpeedKhz").workspaceFolderValue, 4000);
            assert.strictEqual(cfg.get("adapterSpeedKhz"), 4000);
            await cfg.update("adapterSpeedKhz", undefined, restarted.ConfigurationTarget.WorkspaceFolder);
            assert.strictEqual(cfg.inspect("adapterSpeedKhz").workspaceFolderValue, undefined);

            // applyConfigChanges persists and clears values in workspaceConfigStore.
            restarted.__clion.applyConfigChanges({ "emberprobe.adapterSpeedKhz": 12000 });
            assert.strictEqual(new FileMemento(wsFile).get("emberprobe.adapterSpeedKhz"), 12000);
            restarted.__clion.applyConfigChanges({ "emberprobe.adapterSpeedKhz": undefined });
            assert.strictEqual(new FileMemento(wsFile).get("emberprobe.adapterSpeedKhz"), undefined);

            // savePreference uses updatePreference so writing rtt.channels does not lock out with SETTING_CONFLICT.
            const { savePreference } = require(path.join(REPO_ROOT, "src", "services", "frontendSettings"));
            await cfg.update("rtt.channels", [0], restarted.ConfigurationTarget.Workspace);
            await savePreference(restarted, "rtt.channels", [0, 1]);
            assert.deepStrictEqual(cfg.get("rtt.channels"), [0, 1]);
        } finally {
            restarted.__clion.dispose();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
}

async function run() {
    await testIdeInteractions();
    await testFileMemento();
    await testPersistentConfigurationStores();
    await testRpcBidirectional();
    await testThemeDefaults();
    await testExtensionContextMembers();
    await testExtensionActivationAndConfig();
    await testExpandableQuickPickAndTimeouts();
    await testBundledOpenOcdIgnoresOpenOcdScripts();
    await testDeploymentGlobalTrustAndController();
}

module.exports = { run };
