"use strict";
const assert = require("assert");
const { createAgentRoutes } = require("../src/services/agentRoutes");
const { AgentService } = require("../src/services/agentService");
const { scenario } = require("./helpers/scenario");

(async () => {
    await scenario(
        "workspace.status returns compact overview by default, stays lazy, and isolates partial section failures",
        async () => {
            let discoverCalls = 0;
            let checkCalls = 0;
            let detectCalls = 0;
            const config = {
                backend: "openocd",
                mcu: "stm32f4x.cfg",
                debugger: "stlink.cfg",
                elf: "build/app.elf",
                selectedProbe: {
                    deviceId: "usb:1",
                    family: "stlink",
                    probe: "stlink.cfg",
                    probeSerial: "SER1",
                    extra: "ignored"
                }
            };
            const host = {
                _configurationStore: { snapshot: () => config, revision: 3 },
                _configurationSnapshot: async () => config,
                _connectedProbes: { selection: () => ({ get: () => null }) },
                _backendRouter: { generation: 2 },
                _elfService: { cache: { sha256: "a".repeat(64) } },
                _debugBridge: { stopEpoch: 5 },
                _commandContext: () => ({ folder: { uri: { fsPath: "/ws/demo" } } }),
                _debugControlService: { status: () => ({ state: "paused", paused: true }) },
                _agentOps: {
                    controlSampling: () => ({ running: true }),
                    discoverProject: () => {
                        discoverCalls++;
                        return { elfs: ["build/app.elf"] };
                    },
                    buildStatus: () => {
                        throw Object.assign(new Error("build unavailable"), { code: "BUILD_SYSTEM_NOT_FOUND" });
                    }
                },
                _openOcdStatusService: {
                    checkEnvironment: () => {
                        checkCalls++;
                        return { state: "ready" };
                    }
                },
                _cubemxConfiguration: {
                    detect: async () => {
                        detectCalls++;
                        return { path: "cubemx" };
                    }
                },
                _rtt: { status: () => ({ state: "running", channels: [{ index: 0 }] }) },
                _rtosViewService: { status: () => ({ supported: true }) },
                _probeCoordinator: { snapshot: () => ({ sampling: true, download: false }) },
                _agentPermissions: { isAllowed: () => true }
            };
            const routes = createAgentRoutes(host, () => assert.fail());
            const overviewRes = await routes["workspace.status"]({});
            assert.strictEqual(discoverCalls, 0);
            assert.strictEqual(checkCalls, 0);
            assert.strictEqual(detectCalls, 0);
            assert.strictEqual(overviewRes.overview.workspace, "demo");
            assert.strictEqual(overviewRes.overview.samplingRunning, true);
            assert.strictEqual(overviewRes.overview.rttState, "running");
            assert.deepStrictEqual(overviewRes.overview.activeOperations, ["sampling"]);
            assert.strictEqual(overviewRes.overview.fullAccess, true);
            assert.strictEqual(overviewRes.overview.probe.extra, undefined);
            assert.deepStrictEqual(overviewRes.stateVersion, {
                configRev: 3,
                elfSha256: "a".repeat(64),
                backendGeneration: 2,
                debugStopEpoch: 5
            });
            // Worker-mode ElfService stores sha256 under cache.elf.sha256; sync fallback stores cache.result.elf.sha256.
            host._elfService = { cache: { elf: { sha256: "b".repeat(64) } } };
            assert.strictEqual((await routes["workspace.status"]({})).stateVersion.elfSha256, "b".repeat(64));
            host._elfService = { cache: { result: { elf: { sha256: "c".repeat(64) } } } };
            assert.strictEqual((await routes["workspace.status"]({})).stateVersion.elfSha256, "c".repeat(64));
            host._elfService = { cache: { sha256: "a".repeat(64) } };
            assert.ok(Buffer.byteLength(JSON.stringify(overviewRes), "utf8") < 1024);

            // Unrelated generation increments do not break subsequent read routes.
            host._backendRouter.generation++;
            host._debugBridge.stopEpoch++;
            assert.strictEqual(routes["debug.status"]({}).paused, true);

            const partial = await routes["workspace.status"]({ sections: ["overview", "build", "discover"] });
            assert.strictEqual(partial.status, "partial");
            assert.strictEqual(partial.succeeded, 2);
            assert.strictEqual(partial.failed, 1);
            assert.deepStrictEqual(partial.failedIndices, [1]);
            assert.strictEqual(partial.errors.build.code, "BUILD_SYSTEM_NOT_FOUND");
            assert.strictEqual(discoverCalls, 1);

            await assert.rejects(() => routes["workspace.status"]({ sections: ["unknown"] }), {
                code: "INVALID_PARAMS"
            });
            await assert.rejects(() => routes["workspace.status"]({ sections: ["overview", "overview"] }), {
                code: "INVALID_PARAMS"
            });
            await assert.rejects(() => routes["workspace.status"]({ sections: ["build"] }), {
                code: "BUILD_SYSTEM_NOT_FOUND"
            });

            const registry = require("../src/backends").createDefaultBackendRegistry(host, { vscode: null });
            const active = registry.get("probe-rs");
            host._backendRouter.activeBackend = () => active;
            Object.assign(config, {
                backend: "openocd",
                probeRsChip: "STM32F407VGTx",
                probeRsTargetDescription: "device.yaml",
                backendStatus: { backend: "probe-rs", requestedBackend: "openocd", pending: true }
            });
            const native = await routes["context.get"]();
            assert.equal(native.target, config.probeRsChip);
            assert.equal(native.backend, "probe-rs");
            assert.equal(native.requestedBackend, "openocd");
            assert.equal(native.pending, true);
        }
    );
    await scenario(
        "workspace.config updates direct settings, SVD/memory/probe/debug bindings, permissions, and returns stateVersion",
        async () => {
            const { store, vscode, dispose, state, elf } = require("./helpers/service-fixture").createFixture();
            try {
                const log = [];
                const host = {
                    _configurationStore: store,
                    _configurationSnapshot: async () => store.snapshot(),
                    _connectedProbes: {
                        selection: () => ({ get: () => null }),
                        selectForAgent: async (args) => {
                            log.push(["probe", args]);
                            return { selected: true };
                        }
                    },
                    _backendRouter: { generation: 4 },
                    _debugBridge: { stopEpoch: 1 },
                    _commandContext: () => ({}),
                    _debugControlService: { status: () => ({}) },
                    _sampling: { status: () => ({}) },
                    _rtt: { status: () => ({}) },
                    _rtosViewService: { status: () => ({}) },
                    _probeCoordinator: { snapshot: () => ({}) },
                    _agentPermissions: { isAllowed: () => false },
                    _svdManager: {
                        bindLibrary: async (args) => {
                            log.push(["svd", args]);
                            return { bound: args.hash };
                        }
                    },
                    _getMemoryAnalysisController: () => ({
                        setSource: async (args) => {
                            log.push(["memory", args]);
                            return { file: args.file };
                        }
                    }),
                    _selectDebugSession: async (args) => {
                        log.push(["debug", args]);
                        return { sessionId: args.sessionId };
                    },
                    _agentFlashService: { permission: async (args) => ({ reset: args.action === "reset" }) },
                    _writes: { agentPermission: async (args) => ({ reset: args.action === "reset" }) }
                };
                host._agentOps = new (require("../src/services/agentOperations").AgentOperations)(host, { vscode });
                const routes = createAgentRoutes(host, async () => ({
                    available: true,
                    devices: [{ id: "usb:99", serial: "SER99" }]
                }));
                const before = store.snapshot();
                await assert.rejects(routes["workspace.config"]({ elf, probeSerial: "missing" }), {
                    code: "PROBE_SELECTED_NOT_FOUND"
                });
                assert.deepStrictEqual(store.snapshot(), before);
                const updated = await routes["workspace.config"]({
                    mcu: "stm32h7x.cfg",
                    settings: { openocdFlashPreset: "dual_bank" },
                    svdHash: "b".repeat(64),
                    memorySource: "build/app.map",
                    probeSerial: "SER99",
                    debugSession: { sessionId: "dbg-1" },
                    resetPermissions: ["flash", "variables"]
                });
                assert.strictEqual(state.get("mcu"), "stm32h7x.cfg");
                assert.strictEqual(updated.svd.bound, "b".repeat(64));
                assert.strictEqual(updated.memorySource.file, "build/app.map");
                assert.strictEqual(updated.probe.selected, true);
                assert.ok(log.some(([kind, args]) => kind === "probe" && args.deviceId === "usb:99"));
                assert.strictEqual(updated.debugSession.sessionId, "dbg-1");
                assert.strictEqual(updated.resetPermissions.flash.reset, true);
                assert.strictEqual(updated.resetPermissions.variables.reset, true);
                assert.strictEqual(updated.stateVersion.backendGeneration, 4);
                assert.ok(updated.stateVersion.configRev >= 1);
                await assert.rejects(() => routes["workspace.config"]({}), { code: "INVALID_PARAMS" });
                await assert.rejects(() => routes["workspace.config"]({ bogus: 1 }), { code: "INVALID_PARAMS" });
                await assert.rejects(() => routes["workspace.config"]({ svd: "a.svd", svdHash: "b".repeat(64) }), {
                    code: "INVALID_PARAMS"
                });
            } finally {
                dispose();
            }
        }
    );
    await scenario("Project concise CubeMX diagnostics and filter RTOS tasks without extra requests", async () => {
        const routes = createAgentRoutes({
            _cubemxService: {
                status: () => ({
                    operationId: "x",
                    status: "failed",
                    result: { large: 1 },
                    error: { code: "STOP", details: { failureLine: "KO" } }
                })
            },
            _rtosViewService: { refresh: () => ({ tasks: [{ name: "Idle" }, { name: "timer" }] }) }
        });
        const op = await routes["cubemx.status"]({ summary: true });
        assert.equal(op.error.failureLine, "KO");
        assert.equal(op.result, undefined);
        assert.deepEqual((await routes["rtos.snapshot"]({ task: "ID" })).tasks, [{ name: "Idle" }]);
    });
    const calls = [];
    let operation = "op-1";
    function stub(prefix = "") {
        return new Proxy(() => {}, {
            get: (_target, key) => stub(prefix ? `${prefix}.${String(key)}` : String(key)),
            apply: (_target, _receiver, args) => {
                calls.push({ method: prefix, args });
                if (prefix === "_getMemoryAnalysisController") return stub(prefix);
                return prefix === "_cubemxService.check" ? { operationId: operation } : { method: prefix };
            }
        });
    }
    const routes = createAgentRoutes(stub(), () => ({ devices: ["probe"] }));
    const bridge = new AgentService({ handlers: routes });
    assert.throws(() => routes["cubemx.cancel"]({}), { code: "INVALID_PARAMS" });
    assert.strictEqual(routes["cubemx.cancel"]({ operationId: "one" }).method, "_cubemxService.cancel");
    const expected = {
        "config.get": "_configurationSnapshot",
        "config.set": "_agentOps.setConfiguration",
        "project.discover": "_agentOps.discoverProject",
        "openocd.check": "_openOcdStatusService.checkEnvironment",
        "probe.select": "_connectedProbes.selectForAgent",
        "probe.scan.targets": "_connectedProbes.scanTargets",
        "cubemx.detect": "_cubemxConfiguration.detect",
        "cubemx.inspect": "_cubemxService.inspect",
        "cubemx.query": "_cubemxService.query",
        "cubemx.prepare": "_cubemxService.prepare",
        "cubemx.candidate": "_cubemxService.generateCandidate",
        "cubemx.start": "_agentOps.startCubeMxOperation",
        "cubemx.status": "_cubemxService.status",
        "cubemx.execute": "_agentOps.executeCubeMx",
        "cubemx.init": "_cubemxService.init",
        "cubemx.permission": "_cubemxService.permission",

        "deployment.list": "_deploymentController.offlineProfiles",
        "variables.describe": "_agentOps.describeVariable",
        "chart.fft": "_agentOps.chartFft",
        "build.status": "_agentOps.buildStatus",
        "project.build": "_agentOps.buildProject",
        "deployment.plan": "_deploymentController.offlinePlan",
        "flash.authorize": "_agentFlashService.authorize",
        "flash.execute": "_agentFlashService.execute",
        "flash.verify": "_agentFlashService.execute",
        "flash.permission": "_agentFlashService.permission",
        "watch.add": "_agentOps.addWatch",
        "watch.list": "_agentOps.listWatch",
        "watch.remove": "_agentOps.removeWatch",
        "chart.panels.list": "_agentOps.listLivePanels",
        "chart.history.query": "_agentOps.queryHistory",
        "chart.history.status": "_agentOps.historyStatus",
        "chart.history.clear": "_agentOps.clearHistory",
        "variables.list": "_agentOps.listVariables",
        "target.control": "_chipInfoService.control",
        "variables.exportCsv": "_agentOps.exportCsv",
        "variables.read": "_agentOps.readVariables",
        "variables.sample": "_agentOps.sampleVariables",
        "sampling.status": "_agentOps.controlSampling",
        "sampling.configure": "_sampling.configure",
        "sampling.start": "_agentOps.controlSampling",
        "sampling.stop": "_agentOps.controlSampling",
        "variables.write": "_writes.writeAgentVariables",
        "variables.write.permission": "_writes.agentPermission",
        "fault.read": "_agentOps.readFault",
        "elf.analyze": "_analyzeElf",
        "memory.source.get": "_getMemoryAnalysisController.getSource",
        "memory.source.set": "_getMemoryAnalysisController.setSource",
        "svd.list": "_svdManager.listLibrary",
        "svd.bind": "_svdManager.bindLibrary",
        "svd.download": "_svdManager.downloadForAgent",
        "peripherals.list": "_svdPeripheralService.list",
        "peripherals.read": "_svdPeripheralService.read",
        "peripherals.write": "_svdPeripheralService.write",
        "debug.status": "_debugControlService.status",
        "rtos.status": "_rtosViewService.status",
        "rtos.snapshot": "_rtosViewService.refresh",
        "debug.start": "_debugControlService.start",
        "debug.control": "_debugControlService.control",
        "debug.select": "_selectDebugSession",
        "debug.breakpoints.list": "_debugControlService.listBreakpoints",
        "debug.breakpoints.update": "_debugControlService.updateBreakpoints"
    };
    for (const [method, target] of Object.entries(expected)) {
        calls.length = 0;
        await bridge.call(method, { values: { elf: "test.elf" }, marker: "request" });
        assert.strictEqual(calls.at(-1).method, target, method);
        if (method === "flash.verify") assert.strictEqual(calls.at(-1).args[1], true);
        if (method === "flash.execute") assert.strictEqual(calls.at(-1).args.length, 1);
        if (method === "config.set") assert.deepStrictEqual(calls.at(-1).args[0], { elf: "test.elf" });
        if (target === "_agentOps.controlSampling") assert.strictEqual(calls.at(-1).args[0], method.split(".")[1]);
        if (method === "peripherals.write")
            assert.deepStrictEqual(
                calls.map(({ method }) => method),
                ["_samplingConfiguration.assertAvailable", "_svdPeripheralService.write"]
            );
        // The Agent route always uses the agent mode: errors are thrown and no probe picker opens.
        if (method === "target.control") assert.strictEqual(calls.at(-1).args[1], true);
        await bridge.call(method);
        if (method !== "config.set") await routes[method](null);
    }
    calls.length = 0;
    const resolvedConfig = await bridge.call("config.get", { resolveOpenOcd: true });
    assert.deepStrictEqual(
        calls.map(({ method }) => method),
        ["_configurationSnapshot", "_samplingConfiguration.assertAvailable", "_agentFlashService.resolveOpenOcd"]
    );
    assert.deepStrictEqual(resolvedConfig.resolvedOpenOcdPath, { method: "_agentFlashService.resolveOpenOcd" });
    assert.deepStrictEqual(await bridge.call("probe.list"), { devices: ["probe"] });
    // The probe the workspace would use is marked; a failed lookup still returns the listing.
    const inventory = { available: true, devices: [{ id: String.raw`USB\A` }, { id: String.raw`USB\B` }] };
    const marked = createAgentRoutes(
        { _connectedProbes: { selectedDeviceId: async () => String.raw`usb\b` } },
        async () => inventory
    );
    assert.deepStrictEqual(await marked["probe.list"]({}), {
        available: true,
        devices: [{ id: String.raw`USB\A` }, { id: String.raw`USB\B`, selected: true }]
    });
    assert.strictEqual(inventory.devices[1].selected, undefined, "the inventory itself is not modified");
    const unmarked = createAgentRoutes(
        {
            _connectedProbes: {
                selectedDeviceId: async () => {
                    throw new Error("scan failed");
                }
            }
        },
        async () => inventory
    );
    assert.strictEqual(await unmarked["probe.list"]({}), inventory);
    await routes["chip.read"]();
    assert.deepStrictEqual(calls.at(-1).args, [true]);
    await bridge.call("cubemx.check");
    assert.strictEqual(calls.at(-1).method, "_agentOps.showCubeMxProgress");
    operation = null;
    await routes["cubemx.check"]();
    assert.strictEqual(calls.at(-1).method, "_cubemxService.check");
    assert.deepStrictEqual(
        new Set(bridge.methods()),
        new Set([
            ...Object.keys(expected),
            "context.get",
            "workspace.status",
            "workspace.config",
            "cubemx.cancel",
            "probe.list",
            "chip.read",
            "cubemx.check",
            "debug.snapshot",
            "debug.inspect",
            "debug.evaluate",
            "memory.read",
            "rtt.status",
            "rtt.configure",
            "rtt.record",
            "rtt.read",
            "rtt.start",
            "rtt.stop",
            "rtt.write",
            "rtt.input.permission"
        ])
    );
    // Data breakpoints go to the sidebar's watchpoint group in the built-in debugger, not to VS Code breakpoints;
    // listing still answers when no built-in session exists.
    calls.length = 0;
    const listed = await bridge.call("debug.breakpoints.list");
    assert.deepStrictEqual(listed.dataBreakpoints, { available: false, paused: false, entries: [] });
    const dataHost = {
        _debugBridge: {
            activeSession: null,
            assertUniqueSession() {
                throw Object.assign(new Error("none"), { code: "DEBUG_SESSION_NOT_ACTIVE" });
            }
        },
        _sidebarDataBreakpoints: { exclusive: (task) => task(), validateName: (name) => name },
        _debugControlService: { updateBreakpoints: () => assert.fail("data breakpoints are not VS Code breakpoints") }
    };
    await assert.rejects(
        createAgentRoutes(dataHost)["debug.breakpoints.update"]({ type: "data", action: "add", variable: "g" }),
        { code: "DEBUG_SESSION_NOT_ACTIVE" }
    );
    const failure = new Error("stale session");
    const guarded = createAgentRoutes({
        _svdPeripheralService: {
            write() {
                throw failure;
            }
        }
    });
    assert.throws(
        () => guarded["peripherals.write"]({}),
        (error) => error === failure
    );
    calls.length = 0;
    const context = { aborted: false, onAbort: () => () => {} };
    await bridge.call("variables.sample", { variables: ["g"] }, { channel: "mcp" }, context);
    assert.strictEqual(calls.at(-1).method, "_agentOps.sampleVariables");
    assert.strictEqual(calls.at(-1).args[2], context, "request abort context reaches sampleVariables");
    await scenario("permission status and revocation remain available without hardware", async () => {
        const grant = () => {
            let trusted = true;
            return {
                status: () => ({ trusted }),
                reset: () => {
                    trusted = false;
                    return { trusted };
                }
            };
        };
        const flash = grant();
        const rtt = grant();
        const variables = grant();
        const offline = createAgentRoutes({
            _samplingConfiguration: {
                assertAvailable() {
                    throw Object.assign(new Error("This chip cannot perform the operation"), {
                        code: "BACKEND_UNSUPPORTED"
                    });
                }
            },
            _agentFlashService: { permission: ({ action }) => flash[action]() },
            _rttInputAuthorization: { summary: rtt.status, reset: rtt.reset },
            _writes: { agentPermission: ({ action }) => variables[action]() }
        });
        for (const method of ["flash.permission", "rtt.input.permission", "variables.write.permission"]) {
            assert.deepEqual(await offline[method]({ action: "status" }), { trusted: true });
            await offline[method]({ action: "reset" });
            assert.deepEqual(await offline[method]({ action: "status" }), { trusted: false });
        }
        assert.throws(() => offline["flash.execute"]({}), { code: "BACKEND_UNSUPPORTED" });
    });

    await scenario(
        "Non-OpenOCD routes handle openocd.check, config.get, debug.start and single-scan probe.list",
        async () => {
            let scans = 0;
            const asserted = [];
            const probeRsRoutes = createAgentRoutes({
                _configurationSnapshot: async () => ({ backend: "probe-rs", openocdPath: "openocd" }),
                _samplingConfiguration: {
                    status: () => ({ backend: "probe-rs" }),
                    assertAvailable: (feature) => {
                        asserted.push(feature);
                        if (feature === "flash") {
                            throw Object.assign(new Error("Pending backend switch"), {
                                code: "PROBE_CONFIGURATION_BUSY"
                            });
                        }
                    }
                },
                _backendRouter: {
                    healthStatus: (id) => ({ backendId: id, state: "missing", key: "backend.helperUnavailable" }),
                    discoverEndpoints: async () => [
                        { backendId: "xrdap", transportKind: "tcp", endpoint: "tcp:192.168.1.9:3240" }
                    ]
                },
                _connectedProbes: {
                    scan: async () => {
                        scans++;
                        return {
                            available: true,
                            cards: [
                                { id: "wireless", cardActions: [{ id: "test", payload: { secret: "host-only" } }] }
                            ],
                            devices: [
                                {
                                    id: "probe-rs:0483:3748:001",
                                    family: "stlink",
                                    vid: "0483",
                                    pid: "3748",
                                    cardActions: [{ id: "pair", payload: { secret: "host-only" } }]
                                }
                            ]
                        };
                    },
                    selectedDeviceId: async (inventory) => inventory?.devices?.[0]?.id || ""
                },
                _debugControlService: { start: async (params) => ({ started: params }) }
            });

            const check = await probeRsRoutes["openocd.check"]();
            assert.strictEqual(check.state, "not_active");
            assert.strictEqual(check.backend, "probe-rs");
            assert.strictEqual(check.health.state, "missing");

            const cfg = await probeRsRoutes["config.get"]({ resolveOpenOcd: true });
            assert.strictEqual(cfg.flashUnavailable.code, "PROBE_CONFIGURATION_BUSY");

            const listed = await probeRsRoutes["probe.list"]({});
            assert.strictEqual(scans, 1, "probe-rs probe.list scans once");
            assert.strictEqual(listed.devices[0].selected, true);
            assert.strictEqual(listed.endpoints.length, 1);
            assert.doesNotMatch(JSON.stringify(listed), /host-only|cardActions/);

            assert.throws(() => probeRsRoutes["debug.start"]({ attach: "yes" }), { code: "INVALID_PARAMS" });
            assert.throws(() => probeRsRoutes["debug.start"]({}), { code: "FLASH_CONFIRMATION_REQUIRED" });
            asserted.length = 0;
            await probeRsRoutes["debug.start"]({ attach: true });
            assert.deepStrictEqual(asserted, ["attachDebug"]);
        }
    );

    await scenario(
        "A2: probe.list preserves PROBE_RS_NOT_INSTALLED and empty devices with real registry and USB present",
        async () => {
            const { BackendRouter, createDefaultBackendRegistry } = require("../src/backends");
            const { ConnectedProbes } = require("../src/services/connectedProbes");
            const cfg = { get: (key, fallback) => (key === "backend" ? "probe-rs" : fallback) };
            const vscode = { workspace: { getConfiguration: () => cfg } };
            const host = {
                _commandContext: () => ({ cwd: process.cwd() }),
                _nativeSamplingService: {
                    async listProbesWithSystem() {
                        throw Object.assign(new Error("helper absent"), { code: "PROBE_RS_NOT_INSTALLED" });
                    }
                },
                _context: { workspaceState: { get: () => undefined } },
                _probeDriverService: { reconcileInventory: (inv) => inv }
            };
            const registry = createDefaultBackendRegistry(host, { vscode });
            const router = new BackendRouter({ registry, getConfig: () => cfg });
            host._backendRouter = router;
            host._connectedProbes = new ConnectedProbes(host, {
                vscode,
                listProbes: async () => ({
                    available: true,
                    devices: [{ id: "usb-1", family: "cmsis-dap", serial: "01" }]
                })
            });
            const r = createAgentRoutes(host);
            const result = await r["probe.list"]({});
            assert.strictEqual(result.available, false);
            assert.strictEqual(result.error?.code, "PROBE_RS_NOT_INSTALLED");
            assert.deepStrictEqual(result.devices, []);
        }
    );

    await scenario(
        "A3: MCP probe.list preserves physical USB selection when an inactive same-family wireless card is registered",
        async () => {
            const { BackendRouter, createDefaultBackendRegistry } = require("../src/backends");
            const { ConnectedProbes } = require("../src/services/connectedProbes");
            const { CACHE_KEYS } = require("../src/cacheKeys");
            const usb = { id: "fixture-usb", family: "cmsis-dap", serial: "01" };
            const cfg = { get: (k, f) => (k === "backend" ? "openocd" : f) };
            const vscode = { workspace: { getConfiguration: () => cfg } };
            const host = {
                _commandContext: () => ({ cwd: process.cwd() }),
                _context: { workspaceState: { get: (k) => (k === CACHE_KEYS.debugger ? "cmsis-dap.cfg" : undefined) } },
                _probeDriverService: { reconcileInventory: (inv) => inv }
            };
            const registry = createDefaultBackendRegistry(host, { vscode });
            registry.register({
                id: "mock-wireless",
                displayName: "Mock Wireless",
                activationMode: "workspace-selected",
                transportKinds: ["tcp"],
                facets: {
                    discovery: {
                        listPassiveProbes: async () => [
                            { id: "fixture-radio", family: "cmsis-dap", serial: "02", icon: "wifi", selectable: false }
                        ]
                    }
                }
            });
            const router = new BackendRouter({ registry, getConfig: () => cfg });
            host._backendRouter = router;
            const listUsb = async () => ({ available: true, devices: [{ ...usb }] });
            host._connectedProbes = new ConnectedProbes(host, { vscode, listProbes: listUsb });
            const r = createAgentRoutes(host, listUsb);
            const listed = await r["probe.list"]({});
            assert.strictEqual(listed.devices.length, 1);
            assert.strictEqual(listed.devices[0].id, usb.id);
            assert.strictEqual(listed.devices[0].selected, true);
        }
    );

    await scenario(
        "6C: third backend routes openocd.check, config.get, and debug.start via declarative backend metadata",
        async () => {
            const { BackendRouter, createDefaultBackendRegistry } = require("../src/backends");
            let requiresConfirm = false;
            const cfg = { get: (k, f) => (k === "backend" ? "mock-third-route" : f) };
            const vscode = { workspace: { getConfiguration: () => cfg } };
            const host = {
                _configurationSnapshot: async () => ({ backend: "mock-third-route", openocdPath: "openocd" }),
                _agentFlashService: {
                    resolveOpenOcd: async () => assert.fail("non-OpenOCD backend must not resolve OpenOCD path")
                },
                _openOcdStatusService: {
                    checkEnvironment: () => assert.fail("non-OpenOCD backend must not invoke OpenOCD checkEnvironment")
                },
                _debugControlService: { start: async (params) => ({ started: params }) }
            };
            const registry = createDefaultBackendRegistry(host, { vscode });
            registry.register({
                id: "mock-third-route",
                displayName: "Mock Third Route",
                activationMode: "workspace-selected",
                usesOpenOcdEnvironment: false,
                transportKinds: ["tcp"],
                checkHealth: () => ({ state: "ready" }),
                resolveCapabilities: () => ({
                    flash: { state: "available" },
                    debug: { state: "available" },
                    attachDebug: { state: "available" }
                }),
                facets: {
                    debug: {
                        get capabilities() {
                            return { requiresFlashConfirmationBeforeLaunch: requiresConfirm };
                        },
                        createServer: () => ({}),
                        startManagedDebug: async () => ({})
                    }
                }
            });
            const router = new BackendRouter({ registry, getConfig: () => cfg });
            host._backendRouter = router;
            host._samplingConfiguration = {
                status: () => router.status(),
                assertAvailable: (f) => router.assertAvailable(f)
            };
            const r = createAgentRoutes(host);

            const check = await r["openocd.check"]();
            assert.strictEqual(check.state, "not_active");
            assert.strictEqual(check.backend, "mock-third-route");
            assert.strictEqual(check.health.state, "ready");

            const configRes = await r["config.get"]({ resolveOpenOcd: true });
            assert.strictEqual(configRes.backend, "mock-third-route");
            assert.strictEqual(configRes.resolvedOpenOcdPath, undefined);

            assert.deepStrictEqual(await r["debug.start"]({}), { started: {} });
            requiresConfirm = true;
            assert.throws(() => r["debug.start"]({}), { code: "FLASH_CONFIRMATION_REQUIRED" });
            assert.deepStrictEqual(await r["debug.start"]({ attach: true }), { started: { attach: true } });
        }
    );
    console.log("Agent route dispatch and peripheral write guards passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
