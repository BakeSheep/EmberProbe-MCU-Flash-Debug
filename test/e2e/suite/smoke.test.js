"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vscode = require("vscode");
const { scenario } = require("../../helpers/scenario");
const { checkMcpConnection } = require("../../../src/services/mcpConnectivity");
const { createLivePanelHandler } = require("../../../src/controllers/livePanelRoutes");
const { getLiveWatchContent } = require("../../../src/liveWatchView");
const { getModernWebviewContent } = require("../../../src/modernView");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

async function waitFor(ready, label) {
    const deadline = Date.now() + 10000;
    while (!ready()) {
        assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

// Run inside the actual Webview layout engine. jsdom has no glyph or overflow measurements.
async function measureWatchCard(sidebar, columns) {
    const item = { name: "uwTick", type: "u32", address: 536870912 };
    const type = sidebar ? "sidebarWatchList" : "watchList";
    const pointer = { ...item, name: "p", address: item.address + 4, isPointer: true, typeName: "volatile uint32_t *" };
    const composite = {
        name: "imu",
        typeName: "MotorEncoderConfiguration_t",
        address: item.address + 8,
        isComposite: true,
        size: 4,
        compositeLayout: { kind: "struct", members: [{ name: "gain", offset: 0, byteSize: 4, watchType: "u32" }] }
    };
    const items = [item, pointer, composite, { ...composite, name: "configuration_sample_ticks", typeName: "Cfg" }];
    // Live Watch chooses its column count from the outer pane before distributing the cards.
    // Pin that width independently of the host window and allow for the gap between columns.
    const pane = document.getElementById(sidebar ? "liveValues" : "valuePane");
    function setWidth(width) {
        const total = columns * width + (columns - 1) * 6;
        pane.style.minWidth = pane.style.maxWidth = total + "px";
    }
    setWidth(310);
    window.dispatchEvent(new MessageEvent("message", { data: { type, items } }));
    if (sidebar) document.getElementById("liveValuesSection").open = true;
    await document.fonts.load('650 19.8px "EmberProbe Source Code Pro"');
    await document.fonts.ready;
    const actualColumns = pane.querySelectorAll(".var-column").length || 1;
    // In two columns the DOM contains the entire left stack before the right stack.
    const card = (entry) => pane.querySelector(`[data-reorder-key="${entry.name}"]`);
    const tick = card(item);
    const cell = tick.querySelector(sidebar ? ".value-number" : ".var-value");
    const name = tick.querySelector(sidebar ? ".value-name" : ".var-name");
    const remove = tick.querySelector(sidebar ? ".watch-remove" : ".remove");
    const rows = ["999", "1000", "1542977123", "-2147483648", "0"].map((text) => {
        cell.textContent = text;
        const label = name.getBoundingClientRect();
        const value = cell.getBoundingClientRect();
        const button = remove.getBoundingClientRect();
        return {
            text,
            visible: value.width > 0 && cell.scrollWidth <= cell.clientWidth && name.scrollWidth <= name.clientWidth,
            separate: label.right <= value.left && value.right <= button.left,
            anchors: [label.left, value.right, value.top, button.left]
        };
    });
    const labels = [];
    function measureLabel(label, badge) {
        const left = label.getBoundingClientRect();
        const right = badge.getBoundingClientRect();
        labels.push({
            name: label.textContent,
            type: badge.textContent,
            fits: [label, badge].every((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth),
            separate: left.right <= right.left
        });
    }
    const pointerRow = card(pointer);
    pointerRow.querySelector(sidebar ? ".value-number" : ".var-value").textContent = "0";
    measureLabel(
        pointerRow.querySelector(sidebar ? ".value-name" : ".var-name"),
        pointerRow.querySelector(sidebar ? ".value-type" : ".member-type")
    );
    setWidth(410);
    for (const head of pane.querySelectorAll(sidebar ? ".sb-comp-head" : ".comp-head")) {
        measureLabel(
            head.querySelector(sidebar ? ".sb-comp-name" : ".comp-name"),
            head.querySelector(sidebar ? ".sb-comp-type" : ".comp-type")
        );
    }
    return { rows, labels, columns: actualColumns };
}

async function checkWatchCard(sidebar, columns = 1) {
    const panel = vscode.window.createWebviewPanel("emberprobe.layoutTest", "Watch layout", vscode.ViewColumn.Active, {
        enableScripts: true
    });
    try {
        let result;
        panel.webview.onDidReceiveMessage((message) => {
            if (message.type === "layoutResult") result = message;
        });
        const html = sidebar ? getModernWebviewContent({}, "en") : getLiveWatchContent({}, "en");
        const script = `<script>(${measureWatchCard})(${sidebar}, ${columns}).then(
            layout => api.postMessage({type: "layoutResult", ...layout}),
            error => api.postMessage({type: "layoutResult", error: String(error)})
        )</script>`;
        panel.webview.html = html.replace("</body>", () => script + "</body>");
        await waitFor(() => result, "Watch card layout");
        assert.ifError(result.error);
        assert.strictEqual(result.columns, columns, "unexpected watch layout");
        assert.strictEqual(result.labels.length, 3);
        for (const label of result.labels) {
            assert.ok(label.fits && label.separate, `name and type must share space: ${JSON.stringify(label)}`);
        }
        for (const row of result.rows) {
            assert.ok(
                row.visible && row.separate,
                `uwTick must fit without overlap or ellipsis: ${JSON.stringify(row)}`
            );
            assert.deepStrictEqual(row.anchors, result.rows[0].anchors, `unstable alignment for ${row.text}`);
        }
    } finally {
        panel.dispose();
    }
}

async function run() {
    const extension = vscode.extensions.getExtension("BakeSheep.emberprobe");
    assert.ok(extension, "EmberProbe extension should be installed in the development host");
    await extension.activate();
    assert.strictEqual(extension.isActive, true);
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(workspace, "E2E workspace should be available");
    assert.ok(
        !fs.existsSync(path.join(workspace, ".emberprobe")),
        "activation alone must not create a workspace .emberprobe directory"
    );

    const commands = new Set(await vscode.commands.getCommands(true));
    for (const command of [
        "mcu-vscode.folderDebug",
        "mcu-vscode.folderAttachDebug",
        "mcu-vscode.folderDownload",
        "mcu-vscode.openLiveWatch",
        "mcu-vscode.startRtt",
        "mcu-vscode.stopRtt",
        "mcu-vscode.showRttTerminals",
        "mcu-vscode.rttSaveLog",
        "mcu-vscode.rttToggleTimestamps",
        "mcu-vscode.rttSelectChannels",
        "mcu-vscode.rttFind",
        "mcu-vscode.rttClearTerminal",
        "mcu-vscode.checkOpenOcd",
        "mcu-vscode.installMcpServer",
        "mcu-vscode.removeLegacySkills",
        "mcu-vscode.enableAgentAccess",
        "mcu-vscode.disableAgentAccess",
        "mcu-vscode.nearDapConfigure",
        "mcu-vscode.nearDapPair",
        "mcu-vscode.nearDapConfigureWifi"
    ]) {
        assert.ok(commands.has(command), `Expected command ${command}`);
    }
    assert.ok(!commands.has("mcu-vscode.manageAgentSkills"));
    console.log("✓ activates and registers public commands");

    // Hosts with the MCP API register the provider; older versions skip it quietly (unit tests cover the skip path).
    const mcpSupported = typeof vscode.lm?.registerMcpServerDefinitionProvider === "function";
    assert.strictEqual(extension.exports.mcpRegistered, mcpSupported);
    const mcpServer = path.join(extension.extensionPath, "dist", "mcp-server.js");
    assert.ok(fs.existsSync(mcpServer), "MCP server is bundled");
    const mcpConnection = await checkMcpConnection({
        command: process.execPath,
        args: [mcpServer],
        env: { ELECTRON_RUN_AS_NODE: "1" }
    });
    assert.strictEqual(
        mcpConnection.state,
        "connected",
        "Editor runtime can start and initialize the bundled MCP server"
    );
    assert.ok(mcpConnection.toolCount > 0);
    for (const [toolsets, toolCount, promptCount] of [
        ["", 35, 5],
        ["all", 40, 6]
    ]) {
        await scenario("Bundled MCP catalog and prompts for " + (toolsets || "plain workspace"), async () => {
            const client = new Client({ name: "emberprobe-extension-host-test", version: "1.0.0" });
            try {
                await client.connect(
                    new StdioClientTransport({
                        command: process.execPath,
                        args: [mcpServer],
                        env: {
                            ELECTRON_RUN_AS_NODE: "1",
                            EMBERPROBE_WORKSPACE: vscode.workspace.workspaceFolders[0].uri.fsPath,
                            EMBERPROBE_MCP_TOOLSETS: toolsets
                        }
                    })
                );
                const { tools } = await client.listTools();
                assert.strictEqual(tools.length, toolCount);
                const { prompts } = await client.listPrompts();
                assert.strictEqual(prompts.length, promptCount);
                assert.strictEqual(
                    prompts.some((p) => p.name === "cubemx_generate"),
                    toolsets === "all"
                );
                for (const { name } of prompts) {
                    const result = await client.getPrompt({ name });
                    assert.match(result.messages[0].content.text, /never fabricate confirmationId/i);
                }
            } finally {
                await client.close();
            }
        });
    }
    console.log(`✓ MCP server definition provider ${mcpSupported ? "registered" : "skipped on this host"}`);

    const config = vscode.workspace.getConfiguration("emberprobe");
    assert.strictEqual(config.get("tclPort"), 6666);
    assert.strictEqual(config.get("sampleFrequencyHz"), 30);
    const settings = extension.packageJSON.contributes.configuration.flatMap((group) =>
        Object.entries(group.properties)
    );
    assert.strictEqual(settings.length, 46);
    assert.strictEqual(config.get("flash.make"), null);
    assert.deepStrictEqual(config.get("trustedExternalFlash"), []);
    assert.strictEqual(config.get("dapPowerDownOnExit"), false);
    assert.strictEqual(config.get("openocdFlashPreset"), "");
    assert.strictEqual(config.get("backend"), "openocd");
    assert.strictEqual(config.get("probeRsChip"), "");
    assert.strictEqual(config.get("probeRsNativePath"), "");
    assert.strictEqual(config.get("xrdap.spec"), "");
    for (const [key, setting] of settings)
        assert.deepStrictEqual(
            vscode.workspace.getConfiguration().inspect(key)?.defaultValue,
            setting.default,
            `${key} must be registered from its settings group`
        );
    for (const key of [
        "probeSerial",
        "sampleIntervalMs",
        "maxSamples",
        "enablePrettyPrinting",
        "prettyPrinterPath",
        "chartBackgroundIcon.enabled",
        "memory.regionKinds",
        "mcp.toolsets",
        "xrdap.unlimitedPeriodUs",
        "nearDap.mode",
        "nearDap.port",
        "nearDap.wifiHost",
        "nearDap.peer",
        "nearDap.peerSave",
        "nearDap.unlimitedFrequencyHz",
        "nearDap.baudrate",
        "nearDap.sleInterval",
        "nearDap.flashKeepAliveMs",
        "nearDap.memoryAp"
    ])
        assert.strictEqual(config.inspect(key)?.defaultValue, undefined, `${key} must no longer be registered`);
    assert.strictEqual(config.get("cmsisDapQuirk"), "auto");
    assert.strictEqual(config.get("prettyPrintingMode"), "builtin");
    assert.deepStrictEqual(config.get("rtt.channels"), [0]);
    assert.strictEqual(config.get("rtt.timestamps"), false);
    assert.strictEqual(config.get("rtt.logFile.enabled"), false);
    await vscode.commands.executeCommand("mcu-vscode.stopRtt");
    console.log("✓ contributes bounded live-watch defaults");

    const { Worker } = require("worker_threads");
    const runWorker = (worker, onResult, timeoutMessage, initialMessage) =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(timeoutMessage)), 5000);
            worker.once("error", (error) => {
                clearTimeout(timer);
                reject(error);
            });
            worker.once("message", (message) => {
                clearTimeout(timer);
                try {
                    onResult(message);
                    resolve();
                } catch (error) {
                    reject(error);
                }
            });
            if (initialMessage) worker.postMessage(initialMessage);
        }).finally(() => worker.terminate());

    await Promise.all([
        ...["openocd", "probe-rs", "xrdap", "near-dap"].map((backend) =>
            runWorker(
                new Worker(path.join(extension.extensionPath, "dist", "samplingWorker.js"), {
                    workerData: { backendId: backend }
                }),
                (result) => {
                    assert.equal(result.id, 1);
                    assert.equal(result.result, true);
                    if (backend === "probe-rs") assert.equal(result.state.capabilities.write, false);
                    console.log(`✓ packaged ${backend} sampling worker starts independently without hardware`);
                },
                "Packaged sampling worker did not respond",
                { id: 1, method: "waitForIdle", args: [100] }
            )
        ),
        runWorker(
            new Worker(path.join(extension.extensionPath, "dist", "svdWorker.js"), {
                workerData: {
                    buffer: Buffer.from(
                        "<device><name>T</name><peripherals><peripheral><name>P</name><baseAddress>0</baseAddress><registers><register><name>R</name><addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>"
                    ),
                    sourcePath: "test.svd"
                }
            }),
            (result) => {
                assert.equal(result.model.registersByPath.size, 1);
                console.log("✓ packaged SVD worker parses independently without hardware");
            },
            "Packaged SVD worker did not respond"
        ),
        runWorker(
            new Worker(path.join(extension.extensionPath, "dist", "elfWorker.js"), {
                workerData: { path: path.join(workspace, "missing-firmware.elf") }
            }),
            (response) => {
                assert.strictEqual(response.type, "failed");
                assert.strictEqual(response.error.code, "ELF_READ_FAILED");
                console.log("✓ packaged ELF worker starts independently without hardware");
            },
            "Packaged ELF worker did not respond"
        )
    ]);

    await vscode.commands.executeCommand("workbench.view.extension.mcu-vscode-container");
    await waitFor(() => extension.exports.viewState().sidebar, "sidebar renderer");
    const provider = extension.exports.debugTestProvider;
    await scenario("Frontend controls leave project settings untouched", async () => {
        const settingsPath = path.join(workspace, ".vscode", "settings.json");
        const snapshot = () => (fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : null);
        const before = snapshot();
        assert.strictEqual(before, null, "activation and sidebar must leave a clean workspace free of settings.json");
        const state = provider._context.workspaceState;
        const saved = state.get("mcu.backend");
        const prefs = ["sampleFrequencyHz", "samplingAdapterSpeedKhz", "rtt.timestamps", "rtt.channels"]
            .map((key) => "mcu.preference." + key)
            .concat("liveWatch.manualSamplingSpeedKhz");
        const original = prefs.map((key) => state.get(key));
        try {
            for (const backend of ["near-dap", "openocd", "probe-rs", "openocd"]) {
                assert.equal(await provider._samplingConfiguration.selectBackend(backend), true);
                assert.equal(provider._samplingConfiguration.status().backend, backend);
                assert.equal(state.get("mcu.backend"), backend);
                assert.strictEqual(snapshot(), before);
                assert.equal(
                    vscode.workspace.getConfiguration("emberprobe").inspect("backend").workspaceValue,
                    undefined
                );
            }
            await provider._sampling.saveFrequency(60);
            await provider._sampling.setSamplingSpeed({ adaptive: false, speedKhz: 4000 });
            await provider._rttTerminals.toggleTimestamps();
            await provider._rttTerminals.setChannels([0, 2], "user");
            assert.deepEqual(
                prefs.slice(0, 4).map((key) => state.get(key)),
                [60, 4000, true, [0, 2]]
            );
            assert.strictEqual(snapshot(), before);
        } finally {
            for (const [i, key] of prefs.entries()) await state.update(key, original[i]);
            provider.samplingFrequencyConfigurationChanged();
            await state.update("mcu.backend", saved);
            provider.connectionConfigurationChanged();
        }
        console.log("✓ backend, sampling and RTT controls leave settings.json absent");
    });
    await scenario("Preserve settings edited in VS Code during Agent confirmation", async () => {
        const key = "cubemx2Path";
        const retained = vscode.workspace.getConfiguration("emberprobe");
        const initial = retained.get(key);
        const previous = retained.inspect(key).globalValue;
        const concurrent = path.join(workspace, "concurrent-cubemx2.exe");
        const store = provider._configurationStore;
        const confirm = store.confirmSettings;
        try {
            store.confirmSettings = async () => {
                await retained.update(key, concurrent, vscode.ConfigurationTarget.Global);
                assert.strictEqual(retained.get(key), initial);
                assert.strictEqual(retained.inspect(key).globalValue, concurrent);
            };
            await assert.rejects(store.update({ [key]: "" }), { code: "CONFIG_UPDATE_STALE" });
            assert.strictEqual(vscode.workspace.getConfiguration("emberprobe").get(key), concurrent);
        } finally {
            store.confirmSettings = confirm;
            await retained.update(key, previous, vscode.ConfigurationTarget.Global);
        }
    });
    await scenario("Failed sampling startup switches off intent and retains its diagnostic", async () => {
        const connection = provider._probeConnectionService;
        const resolveProbe = connection.resolveProbe;
        const activeReadPlan = provider._sampling.activeReadPlan;
        try {
            connection.resolveProbe = async () => "";
            provider._sampling.activeReadPlan = () => [{ name: "counter", address: 0x20000000, size: 4 }];
            await assert.rejects(provider._sampling.start(), { i18nKey: "live.needConfig" });
            const status = provider._sampling.status();
            assert.equal(status.intentEnabled, false);
            assert.equal(status.running, false);
            assert.equal(status.canRead, false);
            assert.equal(status.lastStartError.i18nKey, "live.needConfig");
            assert.equal(provider._probeCoordinator.anyActive(), false);
        } finally {
            connection.resolveProbe = resolveProbe;
            provider._sampling.activeReadPlan = activeReadPlan;
        }
    });
    await scenario(
        "A native startup without a selected probe preserves its diagnostic and avoids OpenOCD",
        async () => {
            const previous = config.inspect("backend")?.workspaceValue;
            const previousChip = config.inspect("probeRsChip")?.workspaceValue;
            const activeReadPlan = provider._sampling.activeReadPlan;
            const selection = provider._nativeSamplingService.selection;
            const helperIssue = provider._nativeSamplingService.helperIssue;
            const resolveOpenOcdPath = provider._resolveOpenOcdPath;
            const postPeripheral = provider._postPeripheralDebugStatus;
            const observedBackends = [];
            provider._postPeripheralDebugStatus = function (...args) {
                observedBackends.push(provider._samplingConfiguration.status().backend);
                return postPeripheral.apply(this, args);
            };
            try {
                await config.update("backend", "probe-rs", vscode.ConfigurationTarget.Workspace);
                await waitFor(() => observedBackends.includes("probe-rs"), "backend-dependent sidebar status refresh");
                await config.update("probeRsChip", "STM32C593RGT6", vscode.ConfigurationTarget.Workspace);
                provider._nativeSamplingService.helperIssue = () => undefined;
                provider._sampling.activeReadPlan = () => [{ name: "counter", address: 0x20000000, size: 4 }];
                provider._nativeSamplingService.selection = () => null;
                provider._resolveOpenOcdPath = async () => assert.fail("native sampling resolved OpenOCD");
                await assert.rejects(provider._sampling.start(), { i18nKey: "backend.selectUsb" });
                const status = provider._sampling.status();
                assert.equal(status.intentEnabled, false);
                assert.equal(status.running, false);
                assert.equal(status.canRead, false);
                assert.equal(status.lastStartError.i18nKey, "backend.selectUsb");
                assert.equal(provider._probeCoordinator.anyActive(), false);
                provider._samplingConfiguration.assertAvailable("flash");
                const previousTransport = config.inspect("transport")?.workspaceValue;
                try {
                    await config.update("transport", "jtag", vscode.ConfigurationTarget.Workspace);
                    await assert.rejects(
                        vscode.commands.executeCommand("mcu-vscode.folderDownload", vscode.Uri.file(workspace)),
                        { code: "BACKEND_BLOCKED", i18nKey: "backend.flashSwd" }
                    );
                    assert.equal(
                        provider._notices.get("flash", "mcu-vscode.download").error.diagnostic.code,
                        "BACKEND_BLOCKED"
                    );
                } finally {
                    await config.update("transport", previousTransport, vscode.ConfigurationTarget.Workspace);
                }
                await config.update("probeRsChip", "STM32H750VB", vscode.ConfigurationTarget.Workspace);
                provider._samplingConfiguration.assertAvailable("flash");
                provider._samplingConfiguration.assertAvailable("debug");
            } finally {
                provider._notices.clear("flash", "mcu-vscode.download");
                provider._sampling.activeReadPlan = activeReadPlan;
                provider._nativeSamplingService.selection = selection;
                provider._nativeSamplingService.helperIssue = helperIssue;
                provider._resolveOpenOcdPath = resolveOpenOcdPath;
                provider._postPeripheralDebugStatus = postPeripheral;
                await config.update("probeRsChip", previousChip, vscode.ConfigurationTarget.Workspace);
                await config.update("backend", previous, vscode.ConfigurationTarget.Workspace);
            }
        }
    );
    await scenario("Discover and persist a CubeMX2 project through the real workspace search", async () => {
        const project = path.join(workspace, "emberprobe-e2e.ioc2");
        const previous = provider._context.workspaceState.get("mcu.iocPath");
        const inspect2 = provider._cubemxFirmware.inspect2;
        fs.copyFileSync(path.resolve(__dirname, "../../fixtures/cubemx2/c593.ioc2"), project);
        try {
            await provider._context.workspaceState.update("mcu.iocPath", "");
            const selected = await provider._cubemxConfiguration.detectIoc({ interactive: false });
            assert.strictEqual(selected, await fs.promises.realpath(project));
            assert.strictEqual(provider._context.workspaceState.get("mcu.iocPath"), selected);
            assert(provider.getModernWebviewContent().includes("emberprobe-e2e.ioc2"));
            provider._cubemxFirmware.inspect2 = async (config) => {
                assert.strictEqual(config.iocPath, selected);
                return {
                    generator: "cubemx2",
                    family: "C5",
                    installed: false,
                    state: "missing",
                    repository: workspace,
                    packs: [
                        {
                            vendor: "STMicroelectronics",
                            name: "stm32c5xx_dfp",
                            requiredVersion: "2.1.0",
                            versions: [],
                            state: "missing"
                        }
                    ]
                };
            };
            await provider._cubemxFirmware.refresh();
            assert.strictEqual(provider._cubemxFirmware.result.generator, "cubemx2");
            assert(provider.getModernWebviewContent().includes("stm32c5xx_dfp"));
        } finally {
            provider._cubemxFirmware.inspect2 = inspect2;
            await provider._context.workspaceState.update("mcu.iocPath", previous);
            fs.unlinkSync(project);
        }
    });
    console.log("✓ discovers CubeMX2 projects and displays pack requirements");
    await scenario("Auto-detect probe-rs chips from both CubeMX formats through the sidebar command", async () => {
        const project = path.join(workspace, "emberprobe-probe-rs.ioc");
        const project2 = path.join(workspace, "emberprobe-probe-rs.ioc2");
        const config = vscode.workspace.getConfiguration("emberprobe");
        const previousBackend = config.inspect("backend").workspaceValue;
        const previousChip = config.inspect("probeRsChip").workspaceValue;
        const chipKey = "mcu.preference.probeRsChip";
        const savedChip = provider._context.workspaceState.get(chipKey);
        const previousProject = provider._context.workspaceState.get("mcu.iocPath");
        const listChips = provider._nativeSamplingService.listChips;
        fs.writeFileSync(project, "Mcu.CPN=STM32H750VBT6\n");
        fs.copyFileSync(path.resolve(__dirname, "../../fixtures/cubemx2/c593.ioc2"), project2);
        try {
            await config.update("backend", "probe-rs", vscode.ConfigurationTarget.Workspace);
            await config.update("probeRsChip", undefined, vscode.ConfigurationTarget.Workspace);
            const settingsFile = path.join(workspace, ".vscode", "settings.json");
            const original = fs.readFileSync(settingsFile, "utf8");
            provider._nativeSamplingService.listChips = async () => [
                { name: "STM32H750VB", packageVariants: ["STM32H750VBTx"] },
                { name: "STM32C593RET6" }
            ];
            for (const [file, chip] of [
                [project, "STM32H750VB"],
                [project2, "STM32C593RET6"]
            ]) {
                await provider._context.workspaceState.update("mcu.iocPath", await fs.promises.realpath(file));
                assert.strictEqual(await provider.commandHandlers["mcu-vscode.autoDetect"](), true);
                assert.strictEqual(provider._context.workspaceState.get(chipKey), chip);
                assert.strictEqual(fs.readFileSync(settingsFile, "utf8"), original);
                assert.ok(provider.getModernWebviewContent().includes(chip));
            }
        } finally {
            provider._nativeSamplingService.listChips = listChips;
            await provider._context.workspaceState.update(chipKey, savedChip);
            await config.update("probeRsChip", previousChip, vscode.ConfigurationTarget.Workspace);
            await config.update("backend", previousBackend, vscode.ConfigurationTarget.Workspace);
            await provider._context.workspaceState.update("mcu.iocPath", previousProject);
            fs.unlinkSync(project);
            fs.unlinkSync(project2);
        }
    });
    const oldAgentAccess = extension.exports.debugTestProvider._context.workspaceState.get("emberprobe.agentAccess");
    try {
        assert.strictEqual(provider._agentPermissions.status().fullAccess, false);
        assert.strictEqual((await provider._agentPermissions.setEnabled(true)).fullAccess, true);
        assert.strictEqual((await provider._agentPermissions.setEnabled(false)).fullAccess, false);
    } finally {
        await provider._context.workspaceState.update("emberprobe.agentFullAccess", undefined);
        await provider._context.workspaceState.update("emberprobe.agentAccess", oldAgentAccess);
        await provider._syncAgentBridge();
    }
    console.log("✓ workspace full-access grants default off, enable and revoke through the real host");
    assert.strictEqual((await provider._configurationSnapshot()).mcu, "");
    const chipPosts = [];
    const originalPost = provider._chipInfoService.onPost;
    provider._chipInfoService.onPost = (message) => {
        chipPosts.push(message);
        originalPost(message);
    };
    try {
        assert.strictEqual(await provider.readChipInfoAction(), null);
        await assert.rejects(provider.readChipInfoAction(true), { code: "CONFIG_INCOMPLETE" });
        assert.strictEqual(chipPosts.at(-1).type, "chipInfoStatus");
        assert.strictEqual(chipPosts.at(-1).state, "error");
        assert.strictEqual(provider._probeCoordinator.anyActive(), false);
    } finally {
        provider._chipInfoService.onPost = originalPost;
    }
    console.log("✓ missing chip configuration returns an error and releases ownership without hardware");
    // The connected-probe row lists whatever the read-only USB inventory finds, including nothing.
    const sidebarHtml = provider.getModernWebviewContent();
    assert.ok(sidebarHtml.includes('id="connectedProbeList"'));
    for (const command of ["mcu-vscode.selectBackend", "mcu-vscode.selectProbeRsChip"]) {
        assert.ok(sidebarHtml.includes(`data-command="${command}"`), command);
        assert.equal(typeof provider.commandHandlers[command], "function");
    }
    // The bundled extension serves src/webview as is: every prelude module is evaluated once.
    const preludeModules = [...sidebarHtml.matchAll(/root\.(Ember\w+) = /g)].map((match) => match[1]);
    assert.ok(preludeModules.length >= 5);
    assert.strictEqual(new Set(preludeModules).size, preludeModules.length, "prelude modules are not repeated");
    const rttXtermAsset = path.join(extension.extensionPath, "dist", "rttPanelXterm.js");
    const rttXtermCss = path.join(extension.extensionPath, "dist", "rttPanelXterm.css");
    const rttXtermEntry = path.join(extension.extensionPath, "scripts", "rtt-xterm-entry.js");
    assert.ok(fs.existsSync(rttXtermAsset), "RTT xterm browser bundle is staged in dist");
    assert.ok(fs.existsSync(rttXtermCss), "RTT xterm stylesheet is staged in dist");
    if (fs.existsSync(rttXtermEntry)) {
        const distMtime = Math.min(fs.statSync(rttXtermAsset).mtimeMs, fs.statSync(rttXtermCss).mtimeMs);
        assert.ok(
            distMtime >= fs.statSync(rttXtermEntry).mtimeMs,
            "staged RTT xterm assets are fresher than their entry source"
        );
    }
    await provider.rttPanel.reveal(true);
    await waitFor(() => provider.rttPanel._ready, "RTT terminal webview ready");
    console.log("✓ renders secured RTT xterm terminal Webview in Extension Host");
    // Activation may already have detected a USB debugger. A passive refresh must preserve it.
    const configuredDebugger = provider._context.workspaceState.get("mcu.debugger");
    const probes = await provider._connectedProbes.refresh();
    assert.ok(probes && typeof probes.state === "string" && Array.isArray(probes.devices));
    assert.strictEqual(probes.debugger, configuredDebugger || "");
    assert.strictEqual(provider._context.workspaceState.get("mcu.debugger"), configuredDebugger);
    console.log(`✓ connected-probe list scanned read-only (${probes.state}, ${probes.devices.length} device(s))`);
    assert.ok(
        !fs.existsSync(path.join(workspace, ".emberprobe")),
        "opening the EmberProbe view must not create .emberprobe"
    );
    await vscode.commands.executeCommand("mcu-vscode.openLiveWatch");
    await waitFor(() => extension.exports.viewState().graph, "graph renderer");
    assert.ok(commands.has("mcu-vscode.selectChartBackgroundIcon"));
    assert.ok(commands.has("mcu-vscode.removeChartBackgroundIcon"));
    const graph = Array.from(provider._livePanels.values())[0];
    await waitFor(() => graph.ready, "waveform ready message");
    const icon = { version: 1, width: 2, height: 1, alphaBase64: "/4A=" };
    const controller = provider.chartBackground();
    const previousIcon = controller.store.read();
    const previousVisibility = controller.store.enabled();
    const sendGraph = createLivePanelHandler(provider, graph, vscode);
    await scenario("The waveform command and RTT terminal boot without external assets", async () => {
        for (const webview of [graph.panel.webview, provider.rttPanel._view.webview]) {
            assert.match(webview.html, /<style nonce="/);
            assert.match(webview.html, /<script nonce="/);
            assert.doesNotMatch(webview.html, /<(?:link[^>]*rel="stylesheet"|script[^>]*src=")/i);
        }
    });
    await scenario("Waveform style edits save only the chosen field into the v2 store", async () => {
        const state = provider._context.workspaceState;
        const name = "__emberprobe_cache_test__";
        const key = "emberprobe.seriesStyles.v2";
        const original = state.get(key);
        try {
            await sendGraph({
                type: "setSeriesStyle",
                name,
                style: { color: "#abcdef", line: "dotted" },
                field: "color"
            });
            assert.deepStrictEqual(state.get(key).styles[name], { color: "#abcdef" });
            assert.strictEqual(state.get(key).version, 2);
        } finally {
            await state.update(key, original);
        }
    });
    const originalVscode = controller.vscode;
    const directory = fs.mkdtempSync(path.join(require("os").tmpdir(), "emberprobe-background-"));
    const png = path.join(directory, "background.png");
    fs.writeFileSync(
        png,
        Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQg0AD3oDfnfpf5cAAAAASUVORK5CYII=",
            "base64"
        )
    );
    // Substitute only the file picker; bytes, browser decoding, routing and persistence use the real host.
    controller.vscode = {
        workspace: vscode.workspace,
        ProgressLocation: vscode.ProgressLocation,
        window: {
            showOpenDialog: async () => [vscode.Uri.file(png)],
            withProgress: vscode.window.withProgress,
            showErrorMessage: (message) => {
                throw new Error(message);
            }
        }
    };
    try {
        await sendGraph({ type: "setChartBackgroundEnabled", enabled: true });
        await sendGraph({ type: "selectChartBackgroundIcon" });
        assert.deepStrictEqual(provider._chartBackgroundState().icon, icon);
        await sendGraph({ type: "setChartBackgroundEnabled", enabled: false });
        assert.equal(provider._chartBackgroundState().enabled, false);
        assert.equal(provider._chartBackgroundState().hasIcon, true);
        assert.equal(provider._chartBackgroundState().icon, null);
        assert.deepStrictEqual(controller.store.read(), icon, "disabling keeps the imported shape");
        await sendGraph({ type: "setChartBackgroundEnabled", enabled: true });
        assert.deepStrictEqual(provider._chartBackgroundState().icon, icon);
        await sendGraph({ type: "removeChartBackgroundIcon" });
        assert.equal(provider._chartBackgroundState().icon, null);
        assert.equal(provider._chartBackgroundState().hasIcon, false);
    } finally {
        controller.vscode = originalVscode;
        await controller.store.setEnabled(previousVisibility);
        await controller.store.update(previousIcon);
        controller.broadcast();
        fs.rmSync(directory, { recursive: true, force: true });
    }
    console.log("✓ persists and removes the waveform background through the real extension host");
    // A serialized hidden editor exists in tabGroups before its WebviewPanel is registered with the provider.
    const pendingTitle = provider._t("lw.panelTitle", { n: 2 });
    const pending = vscode.window.createWebviewPanel("emberprobe.liveWatch", pendingTitle, vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true
    });
    pending.webview.html = "<!doctype html><html><body>Pending waveform restore</body></html>";
    graph.panel.reveal();
    let third;
    try {
        await waitFor(
            () =>
                vscode.window.tabGroups.all.some((group) =>
                    group.tabs.some((tab) => tab.label === pendingTitle && !tab.isActive)
                ),
            "hidden waveform tab inventory"
        );
        const chartStatus = async (params = {}) =>
            (
                await provider._agentService.call(
                    "workspace.status",
                    { sections: ["charts"], ...params },
                    { channel: "mcp" }
                )
            ).charts;
        const listed = (await chartStatus()).panels;
        assert.deepStrictEqual(
            listed.panels.find((panel) => panel.panelId === 2),
            {
                panelId: 2,
                title: pendingTitle,
                visible: false,
                ready: false
            }
        );
        await vscode.commands.executeCommand("mcu-vscode.openLiveWatch");
        third = provider._livePanels.get(3);
        assert.ok(third, "a hidden #2 reserves its number before deserialization");
        await waitFor(() => third.ready, "third waveform ready");
        await provider.restoreLiveWatchPanel(pending, { panelId: 2, watchKey: graph.watchKey });
        const restored = provider._livePanels.get(2);
        pending.reveal();
        await waitFor(() => restored.ready, "restored waveform ready");
        const { history } = await chartStatus({ panelId: 2 });
        assert.strictEqual(history.panelId, 2);
        assert.strictEqual(history.rows, 0);
        assert.notStrictEqual(restored.watchKey, graph.watchKey, "duplicate saved identities get independent storage");
        assert.notStrictEqual(restored.watchKey, third.watchKey);
        assert.strictEqual(provider._context.workspaceState.get("liveWatch.panelBindings")[2], restored.watchKey);
        const labels = [...provider._livePanels.values()].map((entry) => entry.panel.title);
        assert.strictEqual(new Set(labels).size, labels.length);
    } finally {
        pending.dispose();
        third?.panel.dispose();
        graph.panel.reveal();
    }
    console.log("✓ hidden waveform tabs reserve numbers and restored copies keep independent identities");
    assert.ok(
        !fs.existsSync(path.join(workspace, ".emberprobe")),
        "ordinary EmberProbe commands must not create .emberprobe"
    );
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    console.log("✓ renders secured sidebar and live-watch Webviews");
    await scenario("Sidebar uses spare space for long readings", () => checkWatchCard(true));
    await scenario("Live Watch uses spare space for long readings", () => checkWatchCard(false));
    await scenario("Two-column Live Watch keeps long readings and type labels aligned", () => checkWatchCard(false, 2));
    console.log("✓ long watch values fit and remain right-aligned in both Webviews");
}

module.exports = { run };
