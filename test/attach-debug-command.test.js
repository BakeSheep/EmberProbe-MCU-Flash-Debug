"use strict";

const assert = require("assert");
const { assertColumn, assertFields, rejectsCode } = require("./helpers/assertions");
const { loadProvider } = require("./helpers/load-provider");
const { RttController } = require("../src/services/rttController");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { SamplingConfiguration } = require("../src/services/samplingConfiguration");
const { validateNativeDebug, withDebugImages } = require("../src/services/nativeDebug");
const { STARTUP_PHASES } = require("../src/services/debugConfiguration");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { DebugLifecycle } = require("../src/services/debugLifecycle");
const { withService } = require("./helpers/service-fixture");
const { minimalElf } = require("./helpers/elf-fixture");
const { inspectElf } = require("../src/elfFile");
const fs = require("fs");

// The "debug without reset" entry must reuse the managed OpenOCD path but issue a DAP attach,
// so the adapter only halts the core (no reset, no download) and the current state survives.
(async () => {
    const started = [];
    const serverRequests = [];
    const folder = { uri: { fsPath: __dirname, toString: () => "folder" } };
    const values = new Map([
        ["mcu.elfPath", __filename],
        ["mcu.debugger", "stlink.cfg"],
        ["mcu.mcuCore", "stm32f1x.cfg"]
    ]);
    const vscode = {
        workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
        window: { showErrorMessage: () => {}, showWarningMessage: () => {} },
        debug: {
            startDebugging: async (_folder, config) => {
                started.push(config);
                throw new Error("captured");
            }
        }
    };
    const Host = loadProvider(vscode, {
        "./services/debugToolPreflight": { ensureDebugTools: async () => ({ gdbPath: "fake-gdb" }) },
        "./openocdScripts": { ...require("../src/openocdScripts"), resolveOpenOcdLaunch: () => ({}) }
    });
    const host = Object.create(Host.prototype);
    let serverStops = 0;
    let svdLookups = 0;
    const discoveredSvd = "discovered.svd";
    Object.assign(host, {
        _context: { workspaceState: { get: (key) => values.get(key), update: async () => {} } },
        _t: (key) => key,
        _commandContext: () => ({ folder }),
        _postProbeOperationStatus() {},
        _svdManager: {
            pathForDebug: async (selectedFolder) => {
                assert.strictEqual(selectedFolder, folder);
                svdLookups++;
                return discoveredSvd;
            }
        },
        _resolveOpenOcdPath: async () => "openocd",
        _probeCoordinator: new ProbeCoordinator()
    });
    Object.assign(host.debugLaunch, {
        prepareProbe: async () => {},
        startManagedServer: async (_executable, _probe, _target, _cfg, _interactive, _rtos, options, phase) => {
            serverRequests.push(options.request);
            phase?.("preflight");
            phase?.("server");
            return { gdbTarget: "127.0.0.1:3333" };
        },
        armStartupWatchdog: () => new Promise(() => {}),
        clearStartupWatchdog() {},
        stopManagedServer: async () => {
            serverStops++;
            host.debugLaunch.serverLease?.release();
            host.debugLaunch.serverLease = null;
        },
        restoreSampling: async () => {}
    });
    host.commandHandlers = {};
    host.registerCommandHandlers();

    await assert.rejects(host.commandHandlers["mcu-vscode.attachDebug"](), /captured/);
    await assert.rejects(host.commandHandlers["mcu-vscode.debug"](), /captured/);
    assertColumn(started, "request", ["attach", "launch"]);
    assert.deepStrictEqual(serverRequests, ["attach", "launch"]);
    assertFields(started[0], { gdbTarget: "127.0.0.1:3333", type: "emberprobe" });
    assert.strictEqual(serverStops, 2, "a failed start must still release the managed server");
    await scenario("Pass the discovered SVD to the first attach and launch", () => {
        assert.strictEqual(svdLookups, 2);
        for (const config of started) {
            assertFields(config, { svdFile: discoveredSvd, svdPath: discoveredSvd });
        }
    });

    await scenario("Agent debug cannot displace a live sampling lease", async () => {
        const prepare = host.debugLaunch.prepareProbe;
        let handoffs = 0;
        host.debugLaunch.prepareProbe = async () => {
            handoffs++;
        };
        try {
            for (const operation of ["liveWatch", "liveStart"]) {
                const lease = host._probeCoordinator.acquire(operation);
                try {
                    await assert.rejects(host.debugLaunch.start(undefined, undefined, false, { attach: true }), {
                        code: "PROBE_BUSY",
                        details: { activeOperation: operation, requestedOperation: "debugStart" }
                    });
                    assert.ok(host._probeCoordinator.isActive(operation));
                } finally {
                    lease.release();
                }
            }
        } finally {
            host.debugLaunch.prepareProbe = prepare;
        }
        assert.strictEqual(handoffs, 0);
    });
    await scenario("Sampling started while RTT yields stays active during Agent attach", async () => {
        let lease;
        let stops = 0;
        const launch = Object.create(Object.getPrototypeOf(host.debugLaunch));
        launch.host = {
            _probeCoordinator: host._probeCoordinator,
            _connectedProbes: { assertDriverIdle() {} },
            _debugBridge: { setWorkspace() {} },
            _agentOps: { stopReadIfRunning() {} },
            _rtt: {
                async yieldForRestart() {
                    lease = host._probeCoordinator.acquire("liveWatch");
                }
            },
            _sampling: {
                inUse: true,
                stop() {
                    stops++;
                }
            },
            _postConsumerStatuses() {}
        };
        try {
            await assert.rejects(launch.prepareProbe(folder, false), { code: "PROBE_BUSY" });
            assert.strictEqual(stops, 0);
        } finally {
            lease?.release();
        }
    });
    await scenario("attach joins the current server group without acquiring its probe again", async () => {
        const { SharedDebugGroup } = require("../src/services/sharedDebugGroup");
        const lease = host._probeCoordinator.acquire("debugServer");
        const options = { executable: "openocd", probe: "stlink.cfg", target: "stm32f1x.cfg", numberOfProcessors: 2 };
        const controller = { options, ready: true, stop: async () => true };
        const group = new SharedDebugGroup({
            id: "dual",
            workspace: "folder",
            controller,
            lease,
            connection: { targetNames: ["chip.cpu0", "chip.cpu1"], gdbTargets: ["127.0.0.1:3333", "127.0.0.1:3334"] }
        });
        const member = group.reserve("folder", { ...options, serverGroup: "dual", targetProcessor: 0 }, "launch");
        member.lifecycle.clear();
        const launch = host.debugLaunch;
        const old = host._probeConnectionService;
        host._probeConnectionService = { assertCurrent() {} };
        launch.managedGroup = group;
        launch.managedServer = controller;
        const join = (serverGroup) =>
            launch.start(undefined, {
                request: "attach",
                serverGroup,
                numberOfProcessors: 2,
                targetProcessor: 1,
                svdFile: "explicit.svd"
            });
        try {
            await assert.rejects(join("other"), { code: "DEBUG_GROUP_CONFLICT" });
            const second = await join("dual");
            assert.strictEqual(second.gdbTarget, "127.0.0.1:3334");
            assert.ok(host._probeCoordinator.isActive("debugServer"));
            await group.release(second.__emberprobeManagedToken);
        } finally {
            launch.managedGroup = null;
            launch.managedServer = null;
            host._probeConnectionService = old;
            lease.release();
        }
    });

    // An explicit launch.json request is never overridden by the sidebar shortcut.
    const resolved = await host.commandHandlers["mcu-vscode.debug"](
        undefined,
        { request: "launch", svdFile: "explicit.svd" },
        true,
        { attach: true }
    );
    assertFields(resolved, { request: "launch", svdPath: "explicit.svd" });
    assert.strictEqual(svdLookups, 2, "an explicit SVD needs no discovery");
    assert.strictEqual(resolved.__emberprobeStartupTrace, undefined, "only performanceTrace forwards startup phases");

    // performanceTrace forwards the extension-side phases before the adapter starts, as durations only.
    await host.debugLaunch.stopManagedServer();
    const traced = await host.commandHandlers["mcu-vscode.debug"](undefined, {
        request: "launch",
        performanceTrace: true
    });
    const startup = traced.__emberprobeStartupTrace;
    assert(Number.isSafeInteger(startup.startedAt) && startup.startedAt <= Date.now());
    assert.deepStrictEqual(Object.keys(startup.phases), STARTUP_PHASES);
    assert(Object.values(startup.phases).every((duration) => Number.isInteger(duration) && duration >= 0));
    await host.debugLaunch.stopManagedServer();
    let releaseWarmup;
    let warmupStarted;
    const warming = new Promise((resolve) => (warmupStarted = resolve));
    const gate = new Promise((resolve) => (releaseWarmup = resolve));
    host.debugLaunch.gdbWarmup = {
        warm: () => {
            warmupStarted();
            return gate;
        },
        snapshot: () => ({ state: "ready", durationMs: 5300 })
    };
    let prepared = false;
    host.debugLaunch.prepareProbe = async () => (prepared = true);
    const waiting = host.commandHandlers["mcu-vscode.debug"](undefined, {
        request: "launch",
        performanceTrace: true
    });
    await warming;
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(prepared, false, "a cold GDB prepares before stopping sampling or acquiring the probe");
    assert.strictEqual(host._probeCoordinator.anyActive(), false);
    releaseWarmup(true);
    const warmed = await waiting;
    assert(prepared);
    assert.deepStrictEqual(warmed.__emberprobeStartupTrace.gdbWarmup, { state: "ready", durationMs: 5300 });
    await host.debugLaunch.stopManagedServer();
    host.debugLaunch.gdbWarmup = {
        warm: async () => false,
        snapshot: () => ({ state: "failed", durationMs: 30000 })
    };
    const failedWarmup = await host.commandHandlers["mcu-vscode.debug"](undefined, {
        request: "attach",
        performanceTrace: true
    });
    assert.strictEqual(failedWarmup.request, "attach", "a failed optimization does not prevent normal startup");
    assert.strictEqual(failedWarmup.__emberprobeStartupTrace.gdbWarmup.state, "failed");
    await host.debugLaunch.stopManagedServer();
    await scenario("F5 abandons a launch if the backend changes before probe admission", async () => {
        const originalConfig = vscode.workspace.getConfiguration;
        let backend = "openocd";
        vscode.workspace.getConfiguration = () => ({
            get: (key, fallback) => (key === "backend" ? backend : fallback)
        });
        host._samplingConfiguration = new SamplingConfiguration({ host, vscode });
        try {
            for (const phase of ["tools", "prepare"]) {
                backend = "openocd";
                let enter;
                let resume;
                const entered = new Promise((resolve) => (enter = resolve));
                const gate = new Promise((resolve) => (resume = resolve));
                function stall() {
                    enter();
                    return gate;
                }
                host.debugLaunch.gdbWarmup = { warm: phase === "tools" ? stall : async () => true };
                host.debugLaunch.prepareProbe = phase === "prepare" ? stall : async () => {};
                const requests = serverRequests.length;
                const pending = host.debugLaunch.start(undefined, { request: "launch" });
                await entered;
                assert.strictEqual(host._probeCoordinator.anyActive(), false);
                backend = "probe-rs";
                assert.strictEqual(host._samplingConfiguration.status().backend, "probe-rs");
                resume();
                await rejectsCode(pending, "PROBE_CONFIGURATION_CHANGED");
                assert.strictEqual(serverRequests.length, requests);
                assert.strictEqual(host._probeCoordinator.anyActive(), false);
            }
        } finally {
            vscode.workspace.getConfiguration = originalConfig;
            delete host._samplingConfiguration;
        }
    });
    await scenario("F5 uses the effective request on an attach-only backend", async () => {
        const { BackendRegistry } = require("../src/backends/registry");
        const { BackendRouter } = require("../src/backends/router");
        const registry = new BackendRegistry();
        registry.register({
            id: "attach-only",
            displayName: "Attach",
            activationMode: "workspace-selected",
            transportKinds: ["virtual"],
            facets: { debug: { createServer() {} } },
            resolveCapabilities: () => ({ debug: { state: "unsupported" } })
        });
        host._backendRouter = new BackendRouter({ registry });
        const config = await host.debugLaunch.start(undefined, { request: "attach" });
        assert.strictEqual(config.request, "attach");
        assert.strictEqual(serverRequests.at(-1), "attach");
        await host.debugLaunch.stopManagedServer();
        await rejectsCode(
            host.debugLaunch.start(undefined, { request: "launch" }, true, { attach: true }),
            "BACKEND_UNSUPPORTED"
        );
        delete host._backendRouter;
    });
    await scenario("native debug keeps validated image offsets and removes snapshots on failure", async () => {
        await withService(async (fixture) => {
            fs.writeFileSync(fixture.elf, minimalElf());
            const { sha256 } = await inspectElf(fixture.elf);
            const base = { cwd: fixture.temp, elf: fixture.elf, request: "launch", elfSha256: sha256 };
            const images = [
                { file: fixture.elf, format: "hex", offset: "-16" },
                { file: fixture.elf, format: "bin", address: "0x08000400" }
            ];
            let snapshots;
            await assert.rejects(
                withDebugImages({ ...base, loadFiles: images }, async (inputs) => {
                    snapshots = inputs;
                    assert.deepEqual(
                        inputs.map(({ format, address, offset }) => ({ format, address, offset })),
                        [
                            { format: "hex", address: undefined, offset: -16 },
                            { format: "bin", address: 0x08000400, offset: undefined }
                        ]
                    );
                    assert.ok(inputs.every((input) => fs.existsSync(input.file) && input.sha256 === sha256));
                    throw new Error("startup failed after snapshot");
                }),
                /startup failed after snapshot/
            );
            assert.ok(snapshots.every((input) => !fs.existsSync(input.file)));
            await assert.rejects(withDebugImages({ ...base, elfSha256: "wrong" }, assert.fail), /ELF changed/);
            assert.throws(() => validateNativeDebug({}, { serverpath: "openocd" }, "", "attach"), {
                i18nKey: "backend.debugOpenOcdOption"
            });
            assert.throws(() => validateNativeDebug({}, {}, "FreeRTOS", "attach"), { i18nKey: "backend.rtos" });
            assert.throws(() => validateNativeDebug({ preLaunchCommands: ["monitor reset"] }, {}, "", "launch"), {
                i18nKey: "backend.debugOpenOcdOption"
            });
            assert.throws(() => validateNativeDebug({ preLaunchCommands: ["print sample"] }, {}, "", "launch"), {
                i18nKey: "backend.debugPreLaunch"
            });
        });
    });
    await scenario("native commands prepare a single session without resolving OpenOCD", async () => {
        await withService(async (fixture) => {
            fs.writeFileSync(fixture.elf, minimalElf());
            const { sha256 } = await inspectElf(fixture.elf);
            const operations = [];
            const records = [];
            let startupFailure;
            let forgotten = 0;
            host._resolveOpenOcdPath = () => assert.fail("Native debug resolved OpenOCD");
            host._samplingConfiguration = { status: () => ({ backend: "probe-rs" }), assertAvailable() {} };
            host._configurationStore = { snapshot: () => ({ debugger: "cmsis-dap.cfg" }) };
            host._nativeSamplingService = {
                async prepareStandalone(_cwd, forFlash, elf) {
                    assert.strictEqual(forFlash, false);
                    assert.strictEqual(elf, fixture.elf);
                    return { native: { chip: "STM32H750VB", elfSha256: sha256, serial: "ABC" } };
                },
                isCurrent: () => true
            };
            host._samplingController = { intervalMs: 33, resetRuntimeNotices() {} };
            host._firmwareRecord = {
                record: async (image) => records.push(image),
                forget: async () => forgotten++
            };
            let automaticRttStarts = 0;
            host._rttController = new RttController(host, {
                autoStart: () => true,
                onAutoStart: () => automaticRttStarts++
            });
            const launch = host.debugLaunch;
            const launchMethods = Object.getPrototypeOf(launch);
            launch.stopManagedServer = launchMethods.stopManagedServer;
            launch.armStartupWatchdog = launchMethods.armStartupWatchdog;
            launch.clearStartupWatchdog = launchMethods.clearStartupWatchdog;
            launch.lifecycle = new DebugLifecycle(new FakeClock());
            host._debugBridge = { handleMessage() {} };
            host._probeConnectionService = { recordSuccess() {} };
            host.debugLaunch._modules.NativeDebugSession = class {
                constructor(options) {
                    this.options = options;
                }
                async start() {
                    const debug = this.options.native.debug;
                    operations.push(debug);
                    if (startupFailure) throw startupFailure;
                    for (const image of debug.images) {
                        assert.notEqual(image.file, fixture.elf);
                        assert.equal((await inspectElf(image.file)).sha256, sha256);
                    }
                    this.ready = true;
                    return {
                        gdbTarget: "127.0.0.1:4444",
                        elfSha256: sha256,
                        programmed: debug.images.length ? { reset: true } : null
                    };
                }
                async stop() {}
            };
            for (const options of [
                { request: "attach" },
                { request: "launch", loadFiles: [] },
                { request: "launch" }
            ]) {
                const resolved = await host.commandHandlers["mcu-vscode.debug"](undefined, {
                    executable: fixture.elf,
                    ...options
                });
                assertFields(resolved, { __emberprobeNativeDebug: true, __emberprobeNativeElfSha256: sha256 });
                assert.strictEqual(host._probeCoordinator.isActive("debugServer"), true);
                const session = { id: `native-${operations.length}`, configuration: resolved };
                assert.equal(automaticRttStarts, operations.length - 1, "RTT waits for the adapter");
                launch.handleAdapterMessage(session, { type: "event", event: "initialized" });
                assert.equal(automaticRttStarts, operations.length - 1, "RTT also waits for the launch response");
                launch.handleAdapterMessage(session, { type: "response", command: options.request, success: true });
                assert.equal(automaticRttStarts, operations.length);
                await host.debugLaunch.stopManagedServer();
                assert.strictEqual(host._probeCoordinator.anyActive(), false);
            }
            assert.deepEqual(
                operations.map((operation) => [operation.launch, operation.images.length]),
                [
                    [false, 0],
                    [true, 0],
                    [true, 1]
                ]
            );
            assert.equal(records.length, 1);
            assert.equal(records[0].sha256, sha256);
            assert.equal(fs.existsSync(operations[2].images[0].file), false);
            const startWithoutDap = () =>
                host.debugLaunch.startNativeServer({
                    cwd: fixture.temp,
                    executable: fixture.elf,
                    request: "launch"
                });
            host.debugLaunch.startLease = host._probeCoordinator.acquire("debugStart");
            try {
                startupFailure = Object.assign(new Error("Mismatch before the first erase"), {
                    code: "PROBE_RS_DEBUG_ELF_MISMATCH",
                    details: { flashPhase: "preflight" }
                });
                await rejectsCode(startWithoutDap(), "PROBE_RS_DEBUG_ELF_MISMATCH");
                assert.equal(forgotten, 0);
                for (const code of [
                    "PROBE_RS_CONNECTION_FAILED",
                    "PROBE_RS_EXITED",
                    "PROBE_RS_PROTOCOL_ERROR",
                    "PROBE_RS_DEBUG_ELF_MISMATCH"
                ]) {
                    startupFailure = Object.assign(new Error("Could not confirm startup"), { code });
                    await assert.rejects(startWithoutDap(), {
                        code: "PROBE_RS_FLASH_RESULT_UNKNOWN",
                        details: { nativeCode: code, resultUnknown: true }
                    });
                }
                assert.equal(forgotten, 4);
                startupFailure = Object.assign(new Error("Old helper"), { code: "PROBE_RS_DEBUG_HELPER_OLD" });
                await rejectsCode(startWithoutDap(), "PROBE_RS_DEBUG_HELPER_OLD");
                startupFailure = Object.assign(new Error("Old Flash helper"), {
                    code: "PROBE_RS_FLASH_HELPER_OLD",
                    i18nKey: "backend.flashHelperOld",
                    details: { flashPhase: "preflight" }
                });
                await rejectsCode(startWithoutDap(), "PROBE_RS_FLASH_HELPER_OLD");
                assert.equal(forgotten, 4);
            } finally {
                await host.debugLaunch.stopManagedServer();
                host.debugLaunch.startLease?.release();
            }
        });
    });
    console.log("attach-debug-command tests passed");
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
