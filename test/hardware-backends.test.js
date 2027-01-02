"use strict";

const assert = require("assert");
const { assertColumn, assertFields, rejectsCode, throwsCode } = require("./helpers/assertions");
const { scenario } = require("./helpers/scenario");
const { CACHE_KEYS } = require("../src/cacheKeys");
const { FakeClock } = require("./helpers/fake-clock");
const { runBackendContractSuite, createFakeWorkerPort } = require("./helpers/backend-contract-suite");
const {
    HARDWARE_FEATURES,
    DEFAULT_SAMPLING_LIMITS,
    backendError,
    parseTcpTarget,
    defaultLinkProfile,
    normalizeEndpoint,
    validateBackendDescriptor
} = require("../src/backends/contract");
const { BackendRegistry } = require("../src/backends/registry");
const { BackendRouter } = require("../src/backends/router");
const {
    registerWorkerSessionFactory,
    hasWorkerSessionFactory,
    getWorkerSessionFactory,
    createWorkerSession
} = require("../src/backends/workerRegistry");
const { createOpenOcdBackend } = require("../src/backends/openocd");
const { OpenOcdRttTransport } = require("../src/backends/openocd/rttTransport");
const { createProbeRsBackend } = require("../src/backends/probeRs");
const { createXrDapBackend } = require("../src/backends/xrdap");
const { createExternalGdbBackend } = require("../src/backends/externalGdb");
const { createDefaultBackendRegistry } = require("../src/backends");
const samplingWorker = require("../src/samplingWorker");
const { RttController } = require("../src/services/rttController");
const { LiveWatchController } = require("../src/services/liveWatchController");
const { SamplingCoordinator } = require("../src/services/samplingCoordinator");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const webviewRuntime = require("../src/webview/runtime");
const openocdCard = require("../src/webview/sidebar/openocdCard");
const chipView = require("../src/webview/sidebar/chipView");
const samplingSpeedControl = require("../src/webview/liveWatch/samplingSpeedControl");

function createStubHost(overrides = {}) {
    const store = new Map([
        [CACHE_KEYS.debugger, "cmsis-dap.cfg"],
        [CACHE_KEYS.mcuCore, "stm32f4x.cfg"]
    ]);
    return {
        _context: {
            workspaceState: {
                get: (k) => store.get(k),
                update: async (k, v) => store.set(k, v)
            }
        },
        _openOcdStatusService: { status: { state: "ready" } },
        _probeConnectionService: {
            prepare: async () => ({ transport: "swd" }),
            resolveProbe: async () => "cmsis-dap.cfg",
            recordSuccess: async () => {},
            settingsChanged: () => false
        },
        _resolveOpenOcdPath: async () => "/usr/bin/openocd",
        _resolveTclPort: async () => 6666,
        _commandContext: () => ({ cwd: "/workspace", folder: { uri: { fsPath: "/workspace" } } }),
        _t: (key) => key,
        _handleOpenOcdAction: async (action) => ({ handled: action }),
        ...overrides
    };
}

function createStubVscode(configMap = {}) {
    return {
        ConfigurationTarget: { Workspace: 2 },
        Uri: { file: (fsPath) => ({ fsPath }) },
        workspace: {
            workspaceFolders: [{ uri: { fsPath: "/workspace" } }],
            getConfiguration: () => ({
                get: (key, fallback) => (Object.hasOwn(configMap, key) ? configMap[key] : fallback),
                update: async (key, value) => {
                    configMap[key] = value;
                }
            })
        }
    };
}

function samplingFixture(registry, overrides = {}) {
    const decodedCalls = [];
    const host = createStubHost({
        _probeCoordinator: new ProbeCoordinator(),
        _samplingCoordinator: new SamplingCoordinator(),
        _debugBridge: { hasSession: false, hasAnySession: false, setIntent() {}, status: () => ({}) },
        _agentOps: { readRunning: false },
        debugLaunch: { managedServer: null, liveSession: () => null },
        _livePanels: new Map(),
        _historyFeed: { resetWarnings() {}, configure() {}, flushPending: async () => {} },
        _samplingArchive: { append() {} },
        _liveWatchService: {
            decodeConsumerSamples(samples, t) {
                decodedCalls.push({ t, count: samples.length });
                return { scalarSamples: [], compositeSamples: [] };
            }
        },
        _scalarWatchList: () => [{ name: "x", address: 0x20000000, size: 4, type: "uint32_t" }],
        _runtimeExpansions: () => ({}),
        readElfSymbols: () => ({ elf: { sha256: "abc" }, symbols: [], memory: { sections: [] } }),
        _postConsumerStatuses() {},
        _postProbeOperationStatus() {},
        _postLive() {},
        ...overrides
    });
    host._backendRouter = new BackendRouter({
        registry,
        getActiveOperations: () => (host._rtt?.requiresSharedSampling() ? ["rtt"] : [])
    });
    const controller = (host._sampling = new LiveWatchController(host, { vscode: createStubVscode() }));
    return { controller, host, decodedCalls };
}

function samplingDescriptor(id, createSession, activationMode = "workspace-selected") {
    return {
        id,
        displayName: id,
        activationMode,
        ...(activationMode === "auto-overlay" ? { overlayTargets: ["primary", "openocd"] } : {}),
        transportKinds: ["virtual"],
        facets: { sampling: { prepareOptions: async () => ({}), createSession } }
    };
}

function mockSession(options, overrides = {}) {
    return {
        options,
        setWatch() {},
        setIntervalMs() {},
        setSamplingEnabled() {},
        start: async () => {},
        stop: async () => true,
        ...overrides
    };
}

(async () => {
    await scenario(
        "Endpoint normalization handles USB, Wi-Fi TCP (IPv4/IPv6/mDNS), Serial and rejects invalid targets",
        () => {
            const ipv4 = normalizeEndpoint({
                transportKind: "tcp",
                endpoint: "192.168.1.42:3333",
                discoverySource: "manual",
                label: "Lab Wi-Fi Probe"
            });
            assert.strictEqual(ipv4.host, "192.168.1.42");
            assertFields(ipv4, { port: 3333, endpoint: "tcp:192.168.1.42:3333", anonymous: true });
            assert.strictEqual(ipv4.linkProfile.highLatency, true);
            assertFields(ipv4.linkProfile, { allowAutoClockBoost: false, defaultRpcTimeoutMs: 5000 });

            const mdns = normalizeEndpoint({
                transportKind: "tcp",
                host: "dap-bridge.local",
                port: 4444,
                discoverySource: "mdns",
                serial: "WIFI-001",
                tls: true
            });
            assertFields(mdns, { endpoint: "tcp:dap-bridge.local:4444", mdns: true, anonymous: false, tls: true });

            const ipv6 = parseTcpTarget("[fe80::1]:2331");
            assertFields(ipv6, { host: "fe80::1", port: 2331, formatted: "[fe80::1]:2331" });

            const serial = normalizeEndpoint({
                transportKind: "serial",
                path: "COM7",
                baudRate: 921600,
                discoverySource: "serial"
            });
            assertFields(serial, { path: "COM7", baudRate: 921600, endpoint: "serial:COM7" });
            assertFields(serial.linkProfile, { highLatency: true, defaultRpcTimeoutMs: 5000 });

            const usb = normalizeEndpoint({
                transportKind: "usb",
                serial: "066EFF1234",
                deviceId: "usb:0483:3748:066EFF1234"
            });
            assert.strictEqual(usb.anonymous, false);
            assertFields(usb.linkProfile, { highLatency: false, allowAutoClockBoost: true });
            assert.strictEqual(defaultLinkProfile("virtual").highLatency, false);

            for (const bad of [
                { transportKind: "tcp", endpoint: "192.168.1.1" },
                { transportKind: "tcp", endpoint: "192.168.1.1:70000" },
                { transportKind: "tcp", endpoint: "bad host:3333" },
                { transportKind: "tcp", endpoint: "127.0.0.1:0" },
                { transportKind: "serial", path: "" },
                { transportKind: "serial", path: "COM7", baudRate: -1 },
                { transportKind: "unknown", endpoint: "foo" }
            ]) {
                throwsCode(() => normalizeEndpoint(bad), "ENDPOINT_INVALID");
            }
        }
    );

    await scenario(
        "BackendRouter enforces busy pending switch, clears authorizations on generation change, and settles when idle",
        () => {
            let configuredBackend = "openocd";
            let busy = false;
            let cleared = 0;
            const registry = new BackendRegistry();
            registry.register({
                id: "openocd",
                displayName: "OpenOCD",
                activationMode: "workspace-selected",
                transportKinds: ["usb", "tcp"],
                settingKeys: ["openocdPath"],
                resolveCapabilities: () =>
                    Object.fromEntries(HARDWARE_FEATURES.map((f) => [f, { state: "available" }])),
                facets: {}
            });
            registry.register({
                id: "probe-rs",
                displayName: "probe-rs",
                activationMode: "workspace-selected",
                transportKinds: ["usb"],
                settingKeys: ["probeRsPath"],
                resolveCapabilities: () => ({
                    sampling: { state: "available" },
                    targetControl: { state: "unsupported", reason: "probeRs.noTargetControl" }
                }),
                facets: { sampling: { prepareOptions: async () => ({}), createSession: mockSession } }
            });
            assert.throws(
                () =>
                    registry.register({
                        id: "openocd",
                        displayName: "Duplicate",
                        activationMode: "workspace-selected",
                        transportKinds: ["usb"]
                    }),
                /already registered/
            );
            assert.ok(registry.allSettingKeys().includes("backend"));
            assert.ok(registry.allSettingKeys().includes("openocdPath"));
            assert.ok(registry.allSettingKeys().includes("probeRsPath"));

            const router = new BackendRouter({
                registry,
                getConfig: () => ({ get: (key, fallback) => (key === "backend" ? configuredBackend : fallback) }),
                isBusy: () => busy,
                onGenerationChanged: () => cleared++
            });
            const gen0 = router.currentGeneration();
            assert.strictEqual(router.activeBackend().id, "openocd");

            // Switch while busy: generation bumps, authorizations clear, active stays openocd, pending=true blocks all features.
            busy = true;
            configuredBackend = "probe-rs";
            const pendingStatus = router.status();
            assertFields(pendingStatus, { backend: "openocd", requestedBackend: "probe-rs", pending: true });
            assert.strictEqual(pendingStatus.generation, gen0 + 1);
            assert.strictEqual(cleared, 1);
            assertFields(pendingStatus.capabilities.sampling, { state: "blocked", reason: "backend.switchPending" });
            throwsCode(() => router.assertAvailable("sampling"), "PROBE_CONFIGURATION_BUSY");
            throwsCode(() => router.assertGeneration(gen0), "PROBE_CONFIGURATION_CHANGED");

            // Once idle: active backend settles to probe-rs and capability matrix reflects it.
            busy = false;
            const settled = router.status();
            assertFields(settled, { backend: "probe-rs", pending: false });
            assert.strictEqual(settled.capabilities.sampling.state, "available");
            assert.strictEqual(settled.capabilities.targetControl.state, "unsupported");
            throwsCode(() => router.assertAvailable("targetControl"), "BACKEND_UNSUPPORTED");
        }
    );

    await scenario(
        "BackendRouter arbitrates auto-overlay priority, RTT/debug exclusivity, limits merging, upgrade/downgrade and endpoint discovery",
        async () => {
            let activeOperations = [];
            const registry = new BackendRegistry();
            registry.register({
                id: "openocd",
                displayName: "OpenOCD",
                activationMode: "workspace-selected",
                priority: 100,
                transportKinds: ["usb", "tcp"],
                resolveCapabilities: () => ({}),
                facets: {
                    sampling: { limits: () => DEFAULT_SAMPLING_LIMITS },
                    discovery: {
                        discoverEndpoints: async () => [
                            { transportKind: "tcp", endpoint: "192.168.10.20:3333", discoverySource: "script" }
                        ]
                    }
                }
            });
            registry.register({
                id: "xrdap",
                displayName: "XR-DAP",
                activationMode: "auto-overlay",
                overlayTargets: ["openocd"],
                priority: 200,
                transportKinds: ["usb"],
                exclusivity: { holdsPhysicalProbe: true, incompatibleWithActive: ["rtt", "debug"] },
                resolveCapabilities: () => ({}),
                facets: {
                    sampling: {
                        isAvailable: () => true,
                        limits: () => ({ maxFrequencyHz: 100000, maxClockKhz: 50000 }),
                        canHandle: ({ activeItems }) =>
                            Array.isArray(activeItems) && activeItems.every((item) => !item.isComposite),
                        canKeepSession: ({ activeItems }) =>
                            Array.isArray(activeItems) && activeItems.every((item) => !item.isComposite),
                        fallbackErrorCodes: ["XRDAP_HARDWARE_FALLBACK"]
                    }
                }
            });
            registry.register({
                id: "wifi-discovery",
                displayName: "Wi-Fi Discovery",
                activationMode: "explicit-external",
                transportKinds: ["tcp"],
                resolveCapabilities: () => ({}),
                facets: {
                    discovery: {
                        staticEndpoints: true,
                        discoverEndpoints: async () => [
                            { transportKind: "tcp", endpoint: "wifi-probe.local:4444", discoverySource: "mdns" },
                            { transportKind: "tcp", endpoint: "invalid-no-port" }
                        ]
                    }
                }
            });

            const router = new BackendRouter({
                registry,
                getActiveOperations: () => activeOperations
            });

            // Pure scalar plan picks xrdap overlay and merges high-rate sampling limits.
            const scalarPlan = [{ name: "a", address: 0x20000000, size: 4 }];
            const compositePlan = [{ name: "s", address: 0x20000000, size: 16, isComposite: true }];
            assert.strictEqual(router.resolveSamplingBackend({}, scalarPlan).backend.id, "xrdap");
            assert.strictEqual(router.samplingLimits().maxFrequencyHz, 100000);
            assert.strictEqual(router.samplingLimits().maxClockKhz, 50000);

            // Composite plan falls back to primary openocd.
            assert.strictEqual(router.resolveSamplingBackend({}, compositePlan).backend.id, "openocd");
            assert.strictEqual(
                router.canKeepSamplingSession({ options: { backendId: "xrdap" } }, {}, compositePlan),
                false
            );

            // Primary session upgrades to xrdap when plan simplifies, unless fallback failed earlier.
            assert.strictEqual(
                router.shouldUpgradeSamplingSession({ options: { backendId: "openocd" } }, {}, scalarPlan)?.backend.id,
                "xrdap"
            );
            assert.strictEqual(
                router.shouldUpgradeSamplingSession(
                    { options: { backendId: "openocd", overlayFallbackFailed: true } },
                    {},
                    scalarPlan
                ),
                null
            );

            // When RTT is active, xrdap steps down because of incompatibleWithActive: ["rtt"].
            activeOperations = ["rtt"];
            assert.strictEqual(router.resolveSamplingBackend({}, scalarPlan).backend.id, "openocd");
            assert.strictEqual(
                router.canKeepSamplingSession({ options: { backendId: "xrdap" } }, {}, scalarPlan),
                false
            );
            assert.strictEqual(router.samplingLimits().maxFrequencyHz, 200);
            assert.strictEqual(
                router.isFallbackSamplingError("xrdap", backendError("XRDAP_HARDWARE_FALLBACK", "retry")),
                true
            );
            assert.strictEqual(router.isFallbackSamplingError("xrdap", backendError("OTHER_ERROR", "no")), false);

            // Discovery aggregates valid Wi-Fi/TCP endpoints and skips malformed entries.
            const endpoints = await router.discoverEndpoints();
            assert.strictEqual(endpoints.length, 2);
            assertColumn(endpoints, "endpoint", ["tcp:192.168.10.20:3333", "tcp:wifi-probe.local:4444"]);
        }
    );

    await scenario(
        "samplingWorker parks quiet AT handle on stop, reattaches a fresh session, retries once on IO error, and closes on releaseIdle",
        async () => {
            const port = createFakeWorkerPort();
            const startSerials = [];
            const plans = [];
            const pauseReasons = [];
            const closedHandles = [];
            const handlersBySession = [];
            let failFirstReattachedStart = false;
            let sessionIndex = 0;

            samplingWorker.run(port, { backendId: "mock-park", port: "/dev/ttyUSB1" }, (_opts, handlers) => {
                const idx = ++sessionIndex;
                handlersBySession.push(handlers);
                return {
                    capabilities: { drainOnStop: true },
                    setSamplingPlan(plan, delivery) {
                        plans.push([idx, plan, delivery.generation]);
                    },
                    setPauseReason(...callArgs) {
                        pauseReasons.push([idx, ...callArgs]);
                    },
                    async start(idleSerial = null) {
                        startSerials.push({ idx, idleSerial });
                        if (idleSerial && failFirstReattachedStart) {
                            failFirstReattachedStart = false;
                            throw Object.assign(new Error("stale handle"), { code: "NEARDAP_IO" });
                        }
                        return true;
                    },
                    async stop(opts = {}) {
                        if (opts.park) {
                            const handle = { id: idx, closeIdle: () => closedHandles.push(idx) };
                            opts.park(handle);
                        }
                        return true;
                    }
                };
            });

            // 1. Cold start -> stop with parkIdle parks handle #1.
            port.emitHost({ id: 1, method: "start", args: [] });
            await new Promise((r) => setImmediate(r));
            port.emitHost({ id: 2, method: "stop", args: [{ parkIdle: true }] });
            await new Promise((r) => setImmediate(r));
            const stop1 = port.sent.find((m) => m.id === 2);
            assert.strictEqual(stop1?.result, true);
            assert.strictEqual(stop1?.parked, true);

            // 2. Reattach creates fresh session #2 using handle #1; stale events from session #1 are ignored.
            port.emitHost({ reattach: true, options: { backendId: "mock-park", port: "/dev/ttyUSB1" } });
            handlersBySession[0].onError(new Error("stale"));
            port.emitHost({ id: 3, method: "start", args: [] });
            await new Promise((r) => setImmediate(r));
            assert.strictEqual(startSerials[0].idleSerial, null);
            assert.strictEqual(startSerials[1].idx, 2);
            assert.strictEqual(startSerials[1].idleSerial?.id, 1);
            assert.ok(!port.sent.some((m) => m.event === "onError"));

            // 3. Stop parks handle #2; reattach with NEARDAP_IO retries once with a fresh open (session #4).
            port.emitHost({ id: 4, method: "stop", args: [{ parkIdle: true }] });
            await new Promise((r) => setImmediate(r));
            failFirstReattachedStart = true;
            port.emitHost({ reattach: true, options: { backendId: "mock-park", port: "/dev/ttyUSB1" } });
            const plan = { graphItems: [{ name: "counter", address: 0x20000000, size: 4 }] };
            port.emitHost({ id: 40, method: "setSamplingPlan", args: [plan], generation: 1 });
            port.emitHost({ id: 41, method: "setPauseReason", args: ["debug"] });
            port.emitHost({ id: 5, method: "start", args: [] });
            await new Promise((r) => setImmediate(r));
            assert.deepStrictEqual(plans, [
                [3, plan, 1],
                [4, plan, 1]
            ]);
            assert.deepStrictEqual(pauseReasons, [
                [3, "debug"],
                [4, "debug"]
            ]);
            assert.strictEqual(startSerials[2].idx, 3);
            assert.strictEqual(startSerials[2].idleSerial?.id, 2);
            assertFields(startSerials[3], { idx: 4, idleSerial: null });

            // 4. Stop parks handle #4; releaseIdle closes it synchronously without touching active ops.
            port.emitHost({ id: 6, method: "stop", args: [{ parkIdle: true }] });
            await new Promise((r) => setImmediate(r));
            assert.deepStrictEqual(closedHandles, []);
            port.emitHost({ releaseIdle: true });
            assert.deepStrictEqual(closedHandles, [4]);

            // Stop arrives before the stale handle's rejected START resumes.
            port.emitHost({ reattach: true, options: {} });
            port.emitHost({ id: 7, method: "stop", args: [{ parkIdle: true }] });
            await new Promise((r) => setImmediate(r));
            failFirstReattachedStart = true;
            port.emitHost({ reattach: true, options: {} });
            port.emitHost({ id: 8, method: "start", args: [] });
            port.emitHost({ id: 9, method: "stop", args: [{ discardPending: true }] });
            await new Promise((r) => setImmediate(r));
            assert.strictEqual(startSerials.length, 5, "cancelled retry must not open another connection");
            assert.strictEqual(port.sent.find((m) => m.id === 8).error.code, "NEARDAP_IO");
        }
    );

    await scenario(
        "Startup cleanup owns the failed session and retains the lease until exit is confirmed",
        async () => {
            for (const overlay of [false, true]) {
                for (const stopResult of ["closed", "uncertain", "error"]) {
                    const registry = new BackendRegistry();
                    let primaryStarts = 0,
                        stops = 0,
                        failedSession;
                    if (overlay)
                        registry.register(
                            samplingDescriptor("primary", (options) =>
                                mockSession(options, { start: async () => primaryStarts++ })
                            )
                        );
                    const descriptor = samplingDescriptor(
                        "failing",
                        (options) => {
                            failedSession = mockSession(options, {
                                start: async () => {
                                    throw backendError("BAD_START", "startup failed");
                                },
                                stop: async () => {
                                    stops++;
                                    if (stops > 1 || stopResult === "closed") return true;
                                    if (stopResult === "error") throw Error("still connected");
                                    return false;
                                }
                            });
                            return failedSession;
                        },
                        overlay ? "auto-overlay" : "workspace-selected"
                    );
                    descriptor.facets.sampling.fallbackErrorCodes = ["BAD_START"];
                    registry.register(descriptor);
                    const { host, controller } = samplingFixture(registry);
                    if (overlay && stopResult === "closed") await controller.start();
                    else
                        await assert.rejects(controller.start(), {
                            code: stopResult === "closed" ? "BAD_START" : "PROBE_EXIT_UNCONFIRMED"
                        });
                    assert.strictEqual(primaryStarts, Number(overlay && stopResult === "closed"));
                    assert.strictEqual(stops, 1);
                    if (stopResult !== "closed") {
                        assert.strictEqual(controller.session, failedSession);
                        assert.strictEqual(host._probeCoordinator.firstActive(), "liveStart");
                        await rejectsCode(controller.start(), "PROBE_EXIT_UNCONFIRMED");
                    }
                    await controller.stop();
                    assert.strictEqual(host._probeCoordinator.anyActive(), false);
                    assert.strictEqual(controller.session, null);
                }
            }
        }
    );

    await scenario(
        "Ordinary stop delivers tail frames to the UI, history and archive; disconnect discards them",
        async () => {
            for (const discard of [false, true]) {
                const registry = new BackendRegistry();
                const history = [],
                    archive = [],
                    sidebar = [],
                    chart = [],
                    flushes = [];
                let events,
                    stopArgs,
                    disabled = false;
                const frame = (t) => ({ t, samples: [{ name: "x", bytes: [t, 0, 0, 0] }] });
                registry.register(
                    samplingDescriptor("stream", (options, handlers) => {
                        events = handlers;
                        return mockSession(options, {
                            capabilities: { drainOnStop: true },
                            setSamplingEnabled(enabled) {
                                disabled = !enabled;
                            },
                            stop: async (...args) => {
                                stopArgs = args;
                                handlers.onSampleFrames([frame(2)]);
                                return true;
                            }
                        });
                    })
                );
                const { controller, host } = samplingFixture(registry, {
                    _liveWatchService: {
                        decodeConsumerSamples: (samples) => ({
                            scalarSamples: samples.map((s) => ({ name: s.name, value: s.bytes[0] })),
                            compositeSamples: []
                        })
                    },
                    _webviewView: {
                        webview: {
                            postMessage: (msg) => {
                                if (msg.type === "sidebarSampleBatch") sidebar.push(...msg.frames.map((f) => f.t));
                            }
                        }
                    },
                    _samplingArchive: { append: (_samples, t) => archive.push(t) },
                    _debugSamplingScope: () => "scope"
                });
                host._livePanels.set(1, {
                    ready: true,
                    watchKey: "chart",
                    latestSamples: new Map(),
                    post: (msg) => {
                        if (msg.type === "chartValues") chart.push(...msg.samples.map((s) => s.value));
                    }
                });
                await controller.start();
                host._chartHistory = {};
                host._historyFeed.queueAppend = (_entry, _samples, t) => history.push(t);
                host._historyFeed.flushPending = async () => flushes.push([...history]);
                events.onSampleFrames([frame(1)]);
                if (discard) events.onDisconnect(Error("closed"));
                await (discard ? controller.stopPromise : controller.stop());
                events.onSampleFrames([frame(3)]);
                const expected = discard ? [1] : [1, 2];
                assert.deepStrictEqual(history, expected);
                assert.deepStrictEqual(archive, expected);
                assert.deepStrictEqual(flushes.at(-1), expected);
                assert.deepStrictEqual(sidebar, expected);
                assert.deepStrictEqual(chart, discard ? [] : [2]);
                assert.deepStrictEqual(stopArgs, discard ? [{ discardPending: true }] : []);
                assert.strictEqual(disabled, discard);
            }
        }
    );

    await scenario("Manual RTT borrows the primary only after the incompatible sampling overlay exits", async () => {
        for (const result of ["shared", "cancelled", "unconfirmed"]) {
            const registry = new BackendRegistry();
            const trace = [];
            const entering = Promise.withResolvers(),
                exit = Promise.withResolvers();
            let controller;
            const primary = samplingDescriptor("primary", (options) =>
                mockSession(options, {
                    start: async () => trace.push("primary started")
                })
            );
            primary.facets.rtt = {
                createTransport: () => ({
                    startBlock: async (session) => {
                        trace.push("RTT attached");
                        assert.strictEqual(session, controller.session);
                        return { channels: { up: [{ index: 0, size: 16 }] } };
                    },
                    openChannels: async (_session, { onOpened }) => onOpened(),
                    close: async () => {}
                })
            };
            registry.register(primary);
            registry.register(
                samplingDescriptor(
                    "fast",
                    (options) =>
                        mockSession(options, {
                            capabilities: { rtt: false },
                            stop: async () => {
                                entering.resolve();
                                return exit.promise;
                            }
                        }),
                    "auto-overlay"
                )
            );
            const fixture = samplingFixture(registry);
            controller = fixture.controller;
            const { host } = fixture;
            const rtt = (host._rtt = new RttController(host, {
                clock: new FakeClock(),
                autoStart: () => false,
                rttSettings: () => ({ controlBlockAddress: "0x20001000", channels: [0] })
            }));
            await controller.start();
            assert.strictEqual(controller.session.options.backendId, "fast");
            await rtt.start({ origin: "auto" });
            assert.strictEqual(rtt.state, "stopped");
            const starting = rtt.start();
            await entering.promise;
            assert.strictEqual(rtt.requiresSharedSampling(), true);
            assert.strictEqual(host._probeCoordinator.firstActive(), "liveWatch");
            assert.deepStrictEqual(trace, []);
            const cancel = result === "cancelled" ? rtt.stop() : null;
            exit.resolve(result !== "unconfirmed");
            if (result === "unconfirmed") {
                await rejectsCode(starting, "PROBE_EXIT_UNCONFIRMED");
                assert.strictEqual(controller.session.options.backendId, "fast");
                assert.deepStrictEqual(trace, []);
                controller.session.stop = async () => true;
            } else {
                await starting;
                await cancel;
                assert.strictEqual(rtt.state, result === "shared" ? "running" : "stopped");
                assert.deepStrictEqual(
                    trace,
                    result === "shared" ? ["primary started", "RTT attached"] : ["primary started"]
                );
                if (result === "shared") {
                    assert.strictEqual(rtt.source, "live-watch");
                    await controller.refreshSamplingPlan();
                    assert.strictEqual(controller.session.options.backendId, "primary");
                }
            }
            assert.strictEqual(host._probeCoordinator.firstActive(), "liveWatch");
            await rtt.stop();
            await controller.stop();
            assert.strictEqual(host._probeCoordinator.anyActive(), false);
        }
    });

    await scenario(
        "Missing physical facets fail before RTT, sampling, OpenOCD or authorization is touched",
        async () => {
            const { runDownload } = require("../src/services/flashCommand");
            const { AgentFlashService } = require("../src/services/agentFlashService");
            const registry = new BackendRegistry();
            const primary = samplingDescriptor("sampling-only", mockSession);
            primary.resolveCapabilities = () => ({
                flash: { state: "available" },
                faultRead: { state: "blocked", reason: "offline" }
            });
            registry.register(primary);
            const { host } = samplingFixture(registry);
            const router = host._backendRouter;
            const untouched = () => assert.fail("unsupported operation touched a physical or authorization service");
            host._rtt = { yieldForRestart: untouched, requiresSharedSampling: () => false, onSessionsChanged() {} };
            host._sampling.session = { stop: untouched };
            host._notices = { notify() {}, clear() {} };
            host._resolveOpenOcdPath = untouched;
            host._probeCoordinator.acquire("liveWatch");
            assert.strictEqual(router.status().capabilities.flash.state, "unsupported");
            throwsCode(() => router.assertAvailable("typo"), "BACKEND_UNSUPPORTED");
            throwsCode(() => router.assertAvailable("faultRead"), "BACKEND_BLOCKED");
            await rejectsCode(runDownload(host, createStubVscode()), "BACKEND_UNSUPPORTED");
            assert.strictEqual(host._probeCoordinator.firstActive(), "liveWatch");
            const downloads = [];
            registry.register({
                id: "programmer",
                displayName: "Programmer",
                activationMode: "auto-overlay",
                overlayTargets: ["sampling-only"],
                transportKinds: ["virtual"],
                facets: { flash: { download: async (options) => downloads.push(options.elf) } }
            });
            assert.strictEqual(router.assertAvailable("flash").providerId, "programmer");
            const agent = new AgentFlashService({
                getBackendRouter: () => router,
                getConfig: untouched,
                resolveExecutable: untouched,
                coordinator: host._probeCoordinator,
                authorization: { authorize: untouched },
                yieldRtt: untouched,
                yieldOwnRtt: untouched
            });
            for (const operation of ["flash.execute", "flash.verify"]) {
                await rejectsCode(agent.authorize({ operation }), "BACKEND_UNSUPPORTED");
                await rejectsCode(agent.execute({}, operation === "flash.verify"), "BACKEND_UNSUPPORTED");
            }
            host._probeCoordinator.reset();
            host._sampling.session = null;
            host._rtt.yieldForRestart = () => null;
            host._elfView = { refreshBindings: async () => {} };
            await host._context.workspaceState.update(CACHE_KEYS.elfPath, "firmware.elf");
            assert.strictEqual(await runDownload(host, createStubVscode()), true);
            assert.deepStrictEqual(downloads, ["firmware.elf"]);
        }
    );

    await scenario(
        "OpenOcdRttTransport rolls back started servers on partial failure and handles scan timeout",
        async () => {
            const clock = new FakeClock(0);
            const calls = [];
            const transport = new OpenOcdRttTransport({
                clock,
                findFreePort: async () => 50000 + calls.length
            });

            const timeoutSession = {
                rttControl: async () => {
                    throw backendError("OPENOCD_RPC_TIMEOUT", "rpc stalled");
                }
            };
            await rejectsCode(
                transport.startBlock(timeoutSession, {
                    block: { address: 0x20000000, size: 1024, exact: false },
                    pollingIntervalMs: 10,
                    isInterrupted: () => false
                }),
                "RTT_SCAN_TIMEOUT"
            );

            const failServerSession = {
                rttControl: async (req) => {
                    calls.push(req);
                    if (req.operation === "serverStart") {
                        throw Object.assign(new Error("bind failed"), { details: { executed: 1 } });
                    }
                    return {};
                }
            };
            await assert.rejects(
                transport.openChannels(failServerSession, {
                    up: [
                        { index: 0, downChannel: 0 },
                        { index: 1, downChannel: 1 }
                    ],
                    down: [],
                    isActive: () => true,
                    onConnected: () => {},
                    onData: () => {},
                    onChannelLost: () => {}
                }),
                /bind failed/
            );
            assert.strictEqual(
                calls.some((c) => c.operation === "serverStop" && c.ports.length === 1),
                true
            );
        }
    );

    await scenario("Webview modules are capability-driven without backend name hardcoding", () => {
        // runtime.liveState treats any non-none source with canRead=true as fresh.
        assert.strictEqual(webviewRuntime.liveState({}, { source: "probe-rs", canRead: true }).fresh, true);
        assert.strictEqual(webviewRuntime.liveState({}, { source: "xrdap", canRead: true }).fresh, true);
        assert.strictEqual(webviewRuntime.liveState({}, { source: "none", canRead: true }).fresh, false);

        // openocdCard handles generic backendStatus pending and backendHealthStatus actions.
        const notices = new Map();
        const card = openocdCard.create({
            uiState: {},
            setNotice: (area, id, notice) => notices.set(`${area}:${id}`, notice),
            clearNotice: (area, id) => notices.delete(`${area}:${id}`)
        });
        card.onBackendStatus({
            backend: "openocd",
            requestedBackend: "probe-rs",
            pending: true,
            capabilities: { targetControl: { state: "unsupported" } }
        });
        assert.ok(notices.has("global:backend-switch"));
        assert.strictEqual(card.canControlTarget(), false);
        card.onBackendStatus({
            backend: "probe-rs",
            requestedBackend: "probe-rs",
            pending: false,
            capabilities: { targetControl: { state: "available" } }
        });
        assert.strictEqual(notices.has("global:backend-switch"), false);
        assert.strictEqual(card.canControlTarget(), true);

        card.onBackendHealth({
            backendId: "probe-rs",
            state: "missing",
            title: "probe-rs",
            message: "helper missing",
            actions: [{ id: "recheck", label: "Recheck", primary: true }]
        });
        const healthNotice = notices.get("global:backend-health");
        assert.ok(healthNotice);
        assert.deepStrictEqual(healthNotice.actions[0].message, {
            type: "backendHealthAction",
            backendId: "probe-rs",
            action: "recheck"
        });

        // chipView omits pause/continue/reset buttons when canControlTarget is false.
        const baseArgs = {
            t: (k) => k,
            icon: "",
            states: { running: "Running" },
            moreOpen: false
        };
        const withControls = chipView.render(
            { core: "Cortex-M4", targetState: "running" },
            { ...baseArgs, canControlTarget: true }
        );
        const withoutControls = chipView.render(
            { core: "Cortex-M4", targetState: "running" },
            { ...baseArgs, canControlTarget: false }
        );
        assert.ok(withControls.includes("chip-controls"));
        assert.strictEqual(withoutControls.includes("chip-controls"), false);

        // samplingSpeedControl applies dynamic limits and formats backend + telemetryMetrics in rateTitle.
        const slider = {
            min: "1000",
            max: "20000",
            step: "1000",
            value: "2000",
            disabled: false,
            setAttribute: () => {}
        };
        const freqInput = { min: "0.1", max: "200" };
        const fakeDoc = {
            getElementById: (id) =>
                ({
                    samplingClockOption: { classList: { toggle: () => {} } },
                    samplingClockAuto: { checked: true, disabled: false },
                    samplingClockSlider: slider,
                    samplingClockValue: { textContent: "" },
                    frequency: freqInput
                })[id] || null
        };
        const posted = [];
        const ctrl = samplingSpeedControl.create({ document: fakeDoc, post: (msg) => posted.push(msg), t: (k) => k });
        ctrl.receiveConfig({
            adaptive: false,
            samplingAdapterSpeedKhz: 30000,
            limits: {
                minClockKhz: 1000,
                maxClockKhz: 50000,
                clockStepKhz: 1000,
                minFrequencyHz: 0.1,
                maxFrequencyHz: 100000
            }
        });
        assert.strictEqual(slider.max, "50000");
        assert.strictEqual(freqInput.max, "100000");
        assert.strictEqual(ctrl.clampFrequencyHz(50000), 50000);
        ctrl.receiveConfig({ adaptive: true, samplingAdapterSpeedKhz: 0, limits: { supportsAdaptiveClock: false } });
        assert.strictEqual(slider.disabled, false);
        slider.value = "8000";
        slider.oninput();
        assert.strictEqual(slider.value, "8000");
        slider.onchange();
        assert.deepStrictEqual(posted, [{ type: "setSamplingSpeed", adaptive: false, speedKhz: 8000 }]);

        const title = samplingSpeedControl.rateTitle(
            {
                effectiveIntervalMs: 0.1,
                frequencyHz: 10000,
                adapterSpeedKhz: 30000,
                activeBackend: { id: "xrdap", label: "XR-DAP" },
                telemetryMetrics: [{ id: "loss", label: "USB Drops", value: "0" }]
            },
            10000,
            ""
        );
        assert.ok(title.includes("Backend: XR-DAP"));
        assert.ok(title.includes("USB Drops: 0"));
    });

    // Run shared contract conformance suite against all built-in adapters.
    const defaultHost = createStubHost({
        _handleOpenOcdAction: async (action) => ({ action }),
        _resolveOpenOcdPath: async () => "openocd",
        _resolveTclPort: async () => 6666,
        _commandContext: () => ({ cwd: process.cwd() }),
        _flashService: { download: async (_vscode, options) => ({ downloaded: options.backend || "openocd" }) },
        _chipInfoService: {
            chipInfo: {
                readChipInfo: async () => ({ core: "Cortex-M4" }),
                controlTarget: async (_opts, action) => ({ action })
            }
        },
        _faultService: { read: async () => ({ fault: true }) },
        _probeDriverService: { kind: "driver-service" },
        _externalDebug: { kind: "external-debug" },
        _samplingConfiguration: {
            nativeReasons: () => ({}),
            selectBackend: async (id) => ({ selected: id })
        },
        _nativeSamplingService: {
            helperIssue: () => null,
            isCurrent: () => true,
            prepareStandalone: async (cwd) => ({
                backendId: "probe-rs",
                cwd,
                native: { chip: "STM32F407VGTx", vendorId: 0x0483, productId: 0x3748, serial: "066EFF00" }
            }),
            listChips: async () => [{ name: "STM32F407VGTx", family: "STM32F4", core: "Cortex-M4" }],
            readChip: async () => ({ cpuid: 0x410fc241, targetName: "STM32F407VGTx" })
        }
    });
    const defaultVscode = createStubVscode({
        "experimental.externalGdb.enabled": true,
        "experimental.externalGdb.target": "127.0.0.1:2331",
        probeRsChip: "STM32F407VGTx",
        "xrdap.spec": "tcp:192.168.1.25:3240"
    });
    defaultVscode.commands = { executeCommand: async (...args) => args };
    const defaultRegistry = createDefaultBackendRegistry(defaultHost, { vscode: defaultVscode });
    assert.ok(defaultRegistry.has("openocd"));
    assert.ok(defaultRegistry.has("probe-rs"));
    assert.ok(defaultRegistry.has("xrdap"));
    assert.ok(defaultRegistry.has("external-gdb"));
    for (const id of ["openocd", "probe-rs", "xrdap"]) {
        assert.strictEqual(hasWorkerSessionFactory(id), true);
        assert.strictEqual(typeof getWorkerSessionFactory(id), "function");
    }
    assert.strictEqual(getWorkerSessionFactory("nonexistent-backend"), null);
    throwsCode(() => registerWorkerSessionFactory("", () => {}), "BACKEND_INVALID");
    assert.throws(() => registerWorkerSessionFactory("bad-factory", /** @type {any} */ ("not-a-fn")), {
        code: "BACKEND_INVALID"
    });
    throwsCode(() => createWorkerSession({ backendId: "missing-worker" }, {}), "BACKEND_NOT_FOUND");
    assert.ok(createWorkerSession({ backendId: "probe-rs", native: {} }, {}));
    assert.ok(createWorkerSession({ backendId: "xrdap" }, {}));

    await runBackendContractSuite("openocd", (h, m) => createOpenOcdBackend(h, m), {
        host: defaultHost,
        modules: { vscode: defaultVscode },
        sampleConnection: {
            probe: "stlink.cfg",
            target: "stm32f4x.cfg",
            probeSerial: "066EFF00",
            selectionIdentity: { kind: "usb", serial: "066EFF00" }
        },
        sampleEndpoints: [
            { transportKind: "usb", serial: "066EFF00", discoverySource: "usb" },
            { transportKind: "tcp", endpoint: "127.0.0.1:6666", discoverySource: "script" }
        ]
    });

    await runBackendContractSuite("probe-rs", (h, m) => createProbeRsBackend(h, m), {
        host: defaultHost,
        modules: { vscode: defaultVscode },
        sampleConnection: {
            native: { chip: "STM32F407VGTx", vendorId: 0x0483, productId: 0x3748, serial: "066EFF00" }
        },
        sampleEndpoints: [{ transportKind: "usb", serial: "066EFF00", discoverySource: "usb" }]
    });

    await runBackendContractSuite("xrdap", (h, m) => createXrDapBackend(h, m), {
        host: defaultHost,
        modules: { vscode: defaultVscode },
        sampleConnection: {
            probe: "cmsis-dap.cfg",
            target: "stm32f4x.cfg",
            selectionIdentity: { kind: "tcp", endpoint: "192.168.1.25:3240" }
        },
        invalidSettings: [
            { settings: { "xrdap.spec": "bad-spec" }, code: "INVALID_CONFIG_VALUE" },
            { settings: { "xrdap.spec": "tcp:bad-host" }, code: "INVALID_CONFIG_VALUE" }
        ],
        sampleEndpoints: [
            { transportKind: "tcp", endpoint: "192.168.1.25:3240", discoverySource: "manual" },
            { transportKind: "serial", endpoint: "serial:COM7", discoverySource: "serial" }
        ]
    });

    await runBackendContractSuite("external-gdb", (h, m) => createExternalGdbBackend(h, m), {
        host: defaultHost,
        modules: { vscode: defaultVscode },
        sampleConnection: { kind: "tcp", gdbTarget: "192.168.1.10:2331", workspace: process.cwd() },
        invalidSettings: [
            { settings: { "experimental.externalGdb.target": "invalid target" }, code: "EXTERNAL_GDB_INVALID" }
        ],
        sampleEndpoints: [{ transportKind: "tcp", endpoint: "192.168.1.10:2331", discoverySource: "manual" }]
    });

    await scenario(
        "Built-in backend adapters implement health, discovery, connection identity and facets",
        async () => {
            const openocd = defaultRegistry.get("openocd");
            assertColumn(openocd.configFields(), "labelKey", ["sb.selectDebugger", "sb.selectMcu"]);
            assert.strictEqual(openocd.checkHealth().state, "ready");
            defaultHost._openOcdStatusService.status = { state: "missing" };
            assert.strictEqual(openocd.checkHealth().actions.length, 2);
            assert.deepStrictEqual(await openocd.handleHealthAction("check"), { action: "check" });
            defaultHost._openOcdStatusService.status = { state: "ready" };
            assert.strictEqual(
                openocd.connectionIdentity({
                    probe: "stlink.cfg",
                    target: "stm32f4x.cfg",
                    probeSerial: "066EFF",
                    selectionIdentity: { kind: "usb", serial: "066EFF" }
                }).backendId,
                "openocd"
            );
            assert.strictEqual(openocd.isConnectionCurrent(null), false);
            assert.strictEqual(openocd.isConnectionCurrent({ options: {} }), true);
            defaultHost._resolvedProbeConnection = {
                selectionIdentity: { kind: "tcp", endpoint: "127.0.0.1:6666" },
                probe: "remote.cfg"
            };
            assert.strictEqual((await openocd.facets.discovery.discoverEndpoints()).length, 1);
            assert.ok(await openocd.facets.discovery.prepareConnection({ probe: "stlink.cfg" }));
            assert.ok(Array.isArray(await openocd.facets.discovery.listTargets()));
            assert.ok(Array.isArray(await openocd.facets.discovery.listInterfaces()));
            defaultHost._probeConnectionService.readTargetIdentity = () => ({ cpuid: 1 });
            assert.deepStrictEqual(openocd.facets.discovery.readTargetIdentity({}), { cpuid: 1 });
            const ocdOpts = await openocd.facets.sampling.prepareOptions({ intervalMs: 50, interactive: false });
            assert.strictEqual(ocdOpts.backendId, "openocd");
            class FakeSession {
                constructor(opts, handlers) {
                    this.options = opts;
                    this.handlers = handlers;
                }
            }
            assert.strictEqual(
                openocd.facets.sampling.createSession({ port: 1 }, {}, FakeSession).options.backendId,
                "openocd"
            );
            assert.deepStrictEqual(await openocd.facets.flash.download({ elf: "a.elf" }), { downloaded: "openocd" });
            assert.throws(() => openocd.facets.debug.validateConfig({ servertype: "external" }, {}), /external/i);
            assert.deepStrictEqual(openocd.facets.debug.validateConfig({ servertype: "openocd" }, { ok: 1 }), {
                ok: 1
            });
            assert.strictEqual(
                openocd.facets.debug.resolveLaunch("openocd", "p.cfg", "t.cfg", "swd", {
                    resolveOpenOcdLaunch: (e, p, t, tr) => `${e}:${p}:${t}:${tr}`
                }),
                "openocd:p.cfg:t.cfg:swd"
            );
            assert.strictEqual(
                openocd.facets.debug.createServer({ port: 1 }, {}, { OpenOcdDebugController: FakeSession }).options
                    .backendId,
                "openocd"
            );
            assert.deepStrictEqual(
                openocd.facets.debug.allocatePorts(2, [], (n) => [n]),
                [2]
            );
            const decorated = openocd.facets.debug.decorateLaunchConfig(
                { request: "launch" },
                { adapterSpeedKhz: 4000, profile: { kind: "tcp" } },
                "stm32c5x.cfg"
            );
            assertFields(decorated, { __emberprobeExplicitDownloadSpeed: true, __emberprobeBackendKind: "tcp" });
            const rttOpts = await openocd.facets.rtt.prepareOwnSessionOptions({ deferTclPort: true });
            assert.strictEqual(rttOpts.backendId, "openocd");
            assert.strictEqual(openocd.facets.rtt.createOwnSession({}, {}, FakeSession).options.backendId, "openocd");
            assert.ok(openocd.facets.rtt.createTransport({ clock: new FakeClock() }));
            assert.deepStrictEqual(await openocd.facets.chipInfo.read({}), { core: "Cortex-M4" });
            assert.deepStrictEqual(await openocd.facets.chipInfo.control({}, "reset"), { action: "reset" });
            assert.deepStrictEqual(await openocd.facets.fault.read({}), { fault: true });
            assert.strictEqual(typeof openocd.facets.driver.isSupported(), "boolean");
            assert.strictEqual(openocd.facets.driver.service(), defaultHost._probeDriverService);

            const probeRs = defaultRegistry.get("probe-rs");
            assertColumn(probeRs.configFields(), "labelKey", ["native.chip"]);
            assert.strictEqual(probeRs.checkHealth().state, "ready");
            defaultHost._nativeSamplingService.helperIssue = () => "backend.helperUnavailable";
            assert.strictEqual(probeRs.checkHealth().state, "missing");
            assert.deepStrictEqual(await probeRs.handleHealthAction("switchToOpenOcd"), { selected: "openocd" });
            assert.strictEqual(await probeRs.handleHealthAction("configureHelper"), true);
            assert.strictEqual((await probeRs.handleHealthAction("recheck")).state, "missing");
            assert.strictEqual(await probeRs.handleHealthAction("unknown"), null);
            defaultHost._nativeSamplingService.helperIssue = () => null;
            assert.strictEqual(
                probeRs.connectionIdentity({
                    native: { vendorId: 0x0483, productId: 0x3748, serial: "066EFF00", chip: "STM32F407VGTx" }
                }).probe,
                "0483:3748:066EFF00"
            );
            assert.strictEqual(probeRs.isConnectionCurrent({ options: {} }), true);
            assert.strictEqual((await probeRs.facets.discovery.discoverEndpoints()).length, 0);
            assert.strictEqual((await probeRs.facets.discovery.listTargets()).length, 1);
            assert.strictEqual((await probeRs.facets.discovery.prepareConnection()).backendId, "probe-rs");
            assert.strictEqual(
                (await probeRs.facets.sampling.prepareOptions({ intervalMs: 25 })).backendId,
                "probe-rs"
            );
            assert.strictEqual(
                probeRs.facets.sampling.createSession({}, {}, FakeSession).options.backendId,
                "probe-rs"
            );
            assert.deepStrictEqual(await probeRs.facets.flash.download({ elf: "a.elf" }), { downloaded: "probe-rs" });
            assert.strictEqual(
                probeRs.facets.debug.createServer({}, {}, { NativeDebugSession: FakeSession }).options.backendId,
                "probe-rs"
            );
            assert.ok(probeRs.facets.rtt.createTransport({ clock: new FakeClock() }));
            assert.strictEqual((await probeRs.facets.rtt.prepareOwnSessionOptions()).backendId, "probe-rs");
            assert.strictEqual(probeRs.facets.rtt.createOwnSession({}, {}, FakeSession).options.backendId, "probe-rs");
            assert.strictEqual(
                (await probeRs.facets.chipInfo.read({ cwd: process.cwd() })).targetName,
                "STM32F407VGTx"
            );

            const xrdap = defaultRegistry.get("xrdap");
            assert.strictEqual(
                xrdap.connectionIdentity({
                    probe: "cmsis-dap.cfg",
                    target: "stm32f4x.cfg",
                    spec: "serial:COM7",
                    selectionIdentity: { kind: "serial", endpoint: "COM7", anonymous: true }
                }).anonymous,
                true
            );
            assert.strictEqual(
                xrdap.connectionIdentity({
                    probe: "cmsis-dap.cfg",
                    selectionIdentity: {
                        kind: "tcp",
                        endpoint: "192.168.1.25:3240",
                        serial: "XR-1",
                        deviceId: "dev-1",
                        sessionId: "sess-1"
                    }
                }).transportKind,
                "tcp"
            );
            assert.strictEqual(xrdap.connectionIdentity({}).transportKind, "usb");
            assert.strictEqual(xrdap.isConnectionCurrent(null), false);
            assert.strictEqual(xrdap.isConnectionCurrent({ options: {} }), true);
            const xrEndpoints = await xrdap.facets.discovery.discoverEndpoints();
            assert.strictEqual(xrEndpoints.length, 1);
            assert.strictEqual(xrEndpoints[0].endpoint, "tcp:192.168.1.25:3240");
            assert.strictEqual(xrdap.facets.sampling.limits().maxClockKhz, 50000);
            assert.strictEqual(xrdap.facets.sampling.isFallbackError({ code: "XRDAP_UNSUPPORTED_PLAN" }), true);
            assert.strictEqual(xrdap.facets.sampling.isFallbackError({ code: "XRDAP_TIMEOUT" }), true);
            assert.strictEqual(xrdap.facets.sampling.isFallbackError(null), false);
            assert.strictEqual(xrdap.facets.sampling.canKeepSession({ activeItems: [] }), true);
            assert.strictEqual(xrdap.facets.sampling.canUpgradeFrom("probe-rs", { activeItems: [] }), false);
            assert.strictEqual(xrdap.facets.sampling.createSession({}, {}, FakeSession).options.backendId, "xrdap");
            assert.ok(
                xrdap.facets.rtt.createTransport({
                    clock: new FakeClock(),
                    control: async () => ({}),
                    enqueue: (f) => f()
                })
            );
            assert.strictEqual(
                xrdap.resolveCapabilities({ session: { options: { backendId: "xrdap" } } }).rtt.state,
                "available"
            );
            assert.strictEqual(
                xrdap.resolveCapabilities({ session: { options: { backend: "xrdap" } } }).flash.state,
                "unsupported"
            );
            const xrRouter = new BackendRouter({
                registry: defaultRegistry,
                getConfig: () => defaultVscode.workspace.getConfiguration("emberprobe")
            });
            defaultHost._backendRouter = xrRouter;
            assert.strictEqual(xrdap.facets.sampling.isAvailable({ primaryBackend: { id: "probe-rs" } }), false);
            defaultHost._debugBridge = { hasSession: true };
            assert.strictEqual(xrdap.facets.sampling.isAvailable({ primaryBackend: { id: "openocd" } }), false);
            assert.strictEqual(xrdap.facets.sampling.canHandle({}, { id: "openocd" }), false);
            defaultHost._debugBridge = { hasSession: false };
            const oneItem = [{ name: "v", address: 0x20000000, size: 4 }];
            defaultHost._rtt = { requiresSharedOpenOcdSampling: () => true };
            assert.strictEqual(xrdap.facets.sampling.canHandle({ activeItems: oneItem }, { id: "openocd" }), false);
            defaultHost._rtt = { requiresSharedOpenOcdSampling: () => false };
            assert.strictEqual(xrdap.facets.sampling.canHandle({ activeItems: [] }, { id: "openocd" }), false);
            assert.strictEqual(xrdap.facets.sampling.canHandle({ activeItems: oneItem }, { id: "probe-rs" }), false);
            defaultHost._sampling = {
                host: defaultHost,
                session: { options: { backend: "xrdap" } },
                activeReadPlan: () => oneItem,
                consumerTypes: () => ({ graphs: new Map(), sidebar: new Set() }),
                unlimitedEnabled: () => false,
                frequencyHz: 100,
                intervalMs: 10
            };
            assert.strictEqual(xrRouter.samplingLimits().maxClockKhz, 50000);
            assert.strictEqual(xrdap.facets.sampling.canHandle({ activeItems: oneItem }, { id: "openocd" }), true);
            assert.strictEqual(typeof xrdap.facets.sampling.canKeepSession({ activeItems: [] }), "boolean");
            await rejectsCode(xrdap.facets.sampling.prepareOptions({ activeItems: oneItem }), "XRDAP_UNSUPPORTED_PLAN");
            const noOpenOcdXrDap = createXrDapBackend(
                { _backendRouter: { getBackend: () => null } },
                { vscode: createStubVscode({ "xrdap.spec": "usb:0" }) }
            );
            assert.deepStrictEqual(await noOpenOcdXrDap.facets.discovery.discoverEndpoints(), []);
            await rejectsCode(noOpenOcdXrDap.facets.sampling.prepareOptions({}), "BACKEND_NOT_FOUND");
            const serialXrDap = createXrDapBackend(defaultHost, {
                vscode: createStubVscode({ "xrdap.spec": "serial:COM7" })
            });
            assert.strictEqual((await serialXrDap.facets.discovery.discoverEndpoints())[0].transportKind, "serial");
            const badSpecXrDap = createXrDapBackend(defaultHost, {
                vscode: createStubVscode({ "xrdap.spec": "tcp:bad host" })
            });
            assert.deepStrictEqual(await badSpecXrDap.facets.discovery.discoverEndpoints(), []);
            const unknownSpecXrDap = createXrDapBackend(defaultHost, {
                vscode: createStubVscode({ "xrdap.spec": "unknown:spec" })
            });
            assert.deepStrictEqual(await unknownSpecXrDap.facets.discovery.discoverEndpoints(), []);
            delete defaultHost._sampling;
            delete defaultHost._debugBridge;
            delete defaultHost._rtt;

            const external = defaultRegistry.get("external-gdb");
            assert.strictEqual(external.resolveCapabilities().attachDebug.state, "available");
            assert.strictEqual(
                external.connectionIdentity({ gdbTarget: "127.0.0.1:2331", sessionId: "s1" }).backendId,
                "external-gdb"
            );
            assert.strictEqual((await external.facets.discovery.discoverEndpoints()).length, 1);
            assert.strictEqual(external.facets.debug.resolveSettings().gdbTarget, "127.0.0.1:2331");
            assert.strictEqual(
                external.facets.debug.normalizeConfiguration({
                    servertype: "external",
                    request: "attach",
                    executable: "a.elf"
                }).servertype,
                "external"
            );
            assert.strictEqual(external.facets.debug.service(), defaultHost._externalDebug);
        }
    );

    await scenario(
        "Built-in OpenOCD and XR-DAP descriptors cover setting, fallback, download, and RTT adoption hooks",
        async () => {
            const recorded = [];
            const successes = [];
            const { CACHE_KEYS } = require("../src/cacheKeys");
            const wsState = new Map([
                [CACHE_KEYS.debugger, "stlink.cfg"],
                [CACHE_KEYS.mcuCore, "stm32f4x.cfg"]
            ]);
            const mockHost = {
                _context: { workspaceState: { get: (k) => wsState.get(k) } },
                _t: (k) => k,
                _commandContext: () => ({ cwd: process.cwd() }),
                _resolveOpenOcdPath: async (p) => p || "",
                _resolveTclPort: async () => 6666,
                _firmwareRecord: { record: (img) => recorded.push(img) },
                _probeConnectionService: {
                    resolveProbe: async () => "stlink.cfg",
                    prepare: async (req) => ({
                        ...req,
                        probeSerial: "066EFF",
                        selectionIdentity: { kind: "usb", serial: "066EFF" }
                    }),
                    recordSuccess: async (conn) => successes.push(conn),
                    settingsChanged: () => false
                },
                _flashService: { download: async (_v, opts) => opts },
                readElfSymbols: () => ({ memory: { sections: [] } })
            };
            mockHost._sampling = {
                host: mockHost,
                consumerTypes: () => ({ graphs: new Map(), sidebar: new Set() }),
                unlimitedEnabled: () => false,
                frequencyHz: 100,
                intervalMs: 10
            };
            const mockVscode = createStubVscode({
                openocdPath: "openocd",
                transport: "swd",
                "xrdap.spec": "tcp:127.0.0.1:3240"
            });
            const openocd = createOpenOcdBackend(mockHost, { vscode: mockVscode });
            assert.strictEqual(openocd.normalizeSetting("transport", "swd"), "swd");
            throwsCode(() => openocd.normalizeSetting("transport", "SWD"), "OPENOCD_TRANSPORT_INVALID");
            assert.strictEqual(openocd.normalizeSetting("rtos", "FreeRTOS"), "FreeRTOS");
            assert.strictEqual(openocd.normalizeSetting("adapterSpeedKhz", 4000), 4000);
            assert.strictEqual(openocd.normalizeSetting("cmsisDapQuirk", "auto"), "auto");
            assert.strictEqual(openocd.normalizeSetting("other", "keep"), "keep");
            assert.deepStrictEqual(
                await openocd.facets.discovery.listPassiveProbes({
                    systemInventoryPromise: Promise.resolve({ inventory: { available: true, devices: [{ id: "u1" }] } })
                }),
                { available: true, devices: [{ id: "u1" }] }
            );
            assert.deepStrictEqual(await openocd.facets.discovery.listPassiveProbes({}), {
                available: true,
                devices: []
            });
            assert.strictEqual(await openocd.facets.sampling.applyFallbackContext(null), null);
            const appliedFallback = await openocd.facets.sampling.applyFallbackContext(
                {
                    reusedOptions: { probe: "stlink.cfg", target: "stm32f4x.cfg" },
                    extraOptions: { xrdapStartFailed: true }
                },
                { assertActive: () => {} }
            );
            assertFields(appliedFallback, { backendId: "openocd", port: 6666, xrdapStartFailed: true });

            const dlPrepared = await openocd.facets.flash.prepareDownload({
                elfPath: "app.elf",
                cwd: process.cwd(),
                config: mockVscode.workspace.getConfiguration("emberprobe"),
                assertActive: () => {},
                assertOperationCurrent: () => {}
            });
            assert.strictEqual(dlPrepared.options.backend, "openocd");
            await dlPrepared.options.prepare();
            dlPrepared.options.onDownloaded({ path: "app.elf" });
            await dlPrepared.onComplete();
            assert.strictEqual(recorded.length, 1);
            assert.strictEqual(successes.length, 1);

            assert.deepStrictEqual(
                await openocd.facets.flash.prepareDownload({
                    elfPath: "",
                    cwd: process.cwd(),
                    config: mockVscode.workspace.getConfiguration("emberprobe")
                }),
                { warnKey: "msg.configIncomplete" }
            );
            const noExeOpenOcd = createOpenOcdBackend(
                { ...mockHost, _resolveOpenOcdPath: async () => "" },
                { vscode: mockVscode }
            );
            assert.deepStrictEqual(
                await noExeOpenOcd.facets.flash.prepareDownload({
                    elfPath: "app.elf",
                    cwd: process.cwd(),
                    config: mockVscode.workspace.getConfiguration("emberprobe")
                }),
                { warnKey: "notice.openocdRequired" }
            );
            assert.strictEqual(
                (
                    await openocd.facets.debug.prepareConnection({
                        executable: "openocd",
                        probe: "stlink.cfg",
                        target: "stm32f4x.cfg"
                    })
                ).probe,
                "stlink.cfg"
            );

            const xrdap = createXrDapBackend(mockHost, { vscode: mockVscode });
            assert.deepStrictEqual(xrdap.settingKeys, ["xrdap.spec"]);
            assert.strictEqual(xrdap.normalizeSetting("xrdap.spec", "  usb:0  "), "usb:0");
            assert.strictEqual(xrdap.normalizeSetting("other", 42), 42);
            assert.doesNotThrow(() => xrdap.validateSettings({ "xrdap.spec": "tcp:127.0.0.1:3240" }));
            throwsCode(() => xrdap.validateSettings({ "xrdap.spec": "bad spec\n" }), "INVALID_CONFIG_VALUE");

            const fbCtx = xrdap.facets.sampling.extractFallbackContext(
                {
                    code: "XRDAP_TIMEOUT",
                    fallbackReason: "timeout",
                    xrdapConnection: { selectionIdentity: { kind: "usb", serial: "XR99" } }
                },
                {}
            );
            assert.strictEqual(fbCtx.fromBackendId, "xrdap");
            assertFields(fbCtx.extraOptions, { adapterSerial: "XR99", xrdapStartFailed: true });

            const statusObj = { source: "xrdap" };
            xrdap.facets.sampling.augmentStatus(statusObj, { backend: "xrdap", xrdapDroppedFrames: 2 }, null, 10);
            assert.strictEqual(statusObj.noWriteHaltRisk, true);
            assert.strictEqual(typeof xrdap.facets.sampling.chartTelemetry(statusObj), "object");
            assert.strictEqual(xrdap.facets.sampling.startupNotices({ stats: () => ({}) }).length, 0);
            assert.strictEqual(
                xrdap.facets.sampling.startupNotices({ stats: () => ({ xrdapClockFallback: { khz: 4000 } }) })[0].key,
                "live.xrdapClockFallback"
            );

            await rejectsCode(
                xrdap.facets.sampling.shareWithRtt({ session: { options: { nativeOnly: true } } }),
                "RTT_XRDAP_UNSUPPORTED"
            );
            const shareEvents = [];
            await xrdap.facets.sampling.shareWithRtt({
                session: { options: { nativeOnly: false } },
                intent: true,
                intervalMs: 20,
                stop: async (opts) => shareEvents.push(["stop", opts]),
                start: async (_a, ms, reason) => shareEvents.push(["start", ms, reason])
            });
            assert.deepStrictEqual(shareEvents, [
                ["stop", { preserveIntent: true }],
                ["start", 20, "rtt"]
            ]);

            assert.strictEqual(await xrdap.facets.sampling.tryAdoptPrepared({}, { sharedWithRtt: true }), null);
            assert.strictEqual(
                await xrdap.facets.sampling.tryAdoptPrepared(
                    { probe: "stlink.cfg", target: "stm32f4x.cfg" },
                    { activeItems: [], intervalMs: 10 }
                ),
                null
            );
            const nativeOnlyConn = {
                probe: "cmsis-dap.cfg",
                transport: "swd",
                target: "stm32f4x.cfg",
                selectionIdentity: { kind: "usb" },
                selection: { probe: "script-default" }
            };
            await rejectsCode(
                xrdap.facets.sampling.tryAdoptPrepared(nativeOnlyConn, { activeItems: [], intervalMs: 10 }),
                "XRDAP_OPENOCD_UNAVAILABLE"
            );

            assert.strictEqual(
                xrdap.facets.rtt.canHandle({ session: { options: { backend: "xrdap" } } }, { id: "openocd" }),
                true
            );
            assert.strictEqual(xrdap.facets.rtt.canHandle({}, { id: "openocd" }), false);
            assert.strictEqual(
                xrdap.facets.rtt.canHandle({ session: { options: { backend: "xrdap" } } }, { id: "probe-rs" }),
                false
            );
            await rejectsCode(
                xrdap.facets.rtt.tryAdoptPreparedOwnSession(nativeOnlyConn, { exactBlock: false }),
                "RTT_XRDAP_UNSUPPORTED"
            );
            const usbXrDap = createXrDapBackend(mockHost, { vscode: createStubVscode({ "xrdap.spec": "" }) });
            assert.strictEqual(await usbXrDap.facets.rtt.tryAdoptPreparedOwnSession({}, { exactBlock: false }), null);
        }
    );

    await scenario("passive endpoint hooks isolate inactive, stalled and late contributors", async () => {
        const { FakeClock } = require("./helpers/fake-clock");
        const clock = new FakeClock();
        let calls = 0,
            release,
            inactive = 0,
            context;
        const registry = new BackendRegistry();
        registry.register({
            ...samplingDescriptor("primary", mockSession),
            facets: {
                discovery: {
                    discoverEndpoints: () => {
                        calls++;
                        return new Promise((r) => {
                            release = r;
                        });
                    }
                }
            }
        });
        registry.register({
            ...samplingDescriptor("other", mockSession),
            facets: {
                discovery: {
                    discoverEndpoints: () => {
                        inactive++;
                        return [];
                    },
                    listPassiveProbes: (ctx) => {
                        context = ctx;
                        return [];
                    }
                }
            }
        });
        const router = new BackendRouter({ registry, clock, defaultBackendId: "primary" });
        const slow = router.discoverEndpoints({ contributorTimeoutMs: 20 });
        await clock.advance(21);
        assert.deepStrictEqual(await slow, []);
        assert.deepStrictEqual(await router.discoverEndpoints(), []);
        assert.strictEqual(calls, 1);
        assert.strictEqual(inactive, 0);
        release([{ endpoint: "tcp:localhost:1234", transportKind: "tcp" }]);
        await clock.advance(1);
        assert.strictEqual(router.pendingDiscovery.size, 0);
        const driver = { name: "test" };
        await router.listPassiveProbes({ systemInventory: { devices: [{ id: "p", driver }] } });
        assert.strictEqual(context.primaryBackend, undefined);
        assert.ok(Object.isFrozen(context.systemInventory.devices[0].driver));
        assert.notStrictEqual(context.systemInventory.devices[0].driver, driver);
        assert.strictEqual(Object.isFrozen(driver), false);
    });
    await scenario(
        "Batch 6B: third mock backend routes discoverProject, readFault, temporary withProbe, and WriteExecution without backend-ID branches",
        async () => {
            const { AgentOperations } = require("../src/services/agentOperations");
            const { WriteExecution } = require("../src/services/writeExecution");
            const { ProbeCoordinator } = require("../src/probeCoordinator");
            const { FakeClock } = require("./helpers/fake-clock");

            let discoverCalls = 0;
            let faultCalls = 0;
            let tempPrepareCalls = 0;
            let tempSessionStarts = 0;
            let tempSessionStops = 0;
            let writeTransportCalls = 0;

            const registry = new BackendRegistry();
            registry.register({
                id: "mock-third",
                displayName: "Mock Third",
                activationMode: "workspace-selected",
                transportKinds: ["virtual"],
                connectionIdentity: (options) => ({
                    backendId: "mock-third",
                    transportKind: "virtual",
                    deviceId: options?.deviceId || "third-dev-1",
                    target: options?.target || "CM4",
                    anonymous: false
                }),
                assertSessionCurrent: () => {},
                facets: {
                    discovery: {
                        discoverProject: async () => {
                            discoverCalls++;
                            return { backend: "mock-third", elf: "build/third.elf", target: "CM4" };
                        }
                    },
                    fault: {
                        read: async ({ cwd }, getFunctions) => {
                            faultCalls++;
                            return { backend: "mock-third", cwd, functions: getFunctions(), faulted: false };
                        }
                    },
                    sampling: {
                        prepareOptions: async () => {
                            tempPrepareCalls++;
                            return { deviceId: "third-dev-1", target: "CM4" };
                        },
                        createSession: (options) => ({
                            options,
                            capabilities: { read: true, write: true },
                            async start() {
                                tempSessionStarts++;
                            },
                            async stop() {
                                tempSessionStops++;
                                return true;
                            },
                            async readOnce(items) {
                                return items.map((item) => ({ name: item.name, bytes: [1, 0, 0, 0] }));
                            },
                            async writeAndVerify(items) {
                                writeTransportCalls++;
                                return {
                                    before: items.map((item) => ({ name: item.name, bytes: [1, 0, 0, 0] })),
                                    after: items.map((item) => ({ name: item.name, bytes: item.bytes })),
                                    halted: false
                                };
                            }
                        })
                    }
                }
            });
            const vscode = {
                workspace: {
                    getConfiguration: () => ({ get: (key, fb) => (key === "backend" ? "mock-third" : fb) })
                }
            };
            const router = new BackendRouter({
                registry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });
            const elfResult = {
                elf: { path: "build/third.elf", sha256: "sha-third" },
                symbols: [
                    {
                        name: "g_speed",
                        address: 0x20000010,
                        size: 4,
                        watchType: "u32",
                        type: "u32",
                        hasDwarfWriteType: true
                    }
                ],
                functions: [{ name: "main", address: 0x08000100 }],
                memory: { sections: [{ name: ".data", addr: 0x20000000, size: 0x1000, flags: 3 }] }
            };
            const host = {
                _t: (k) => k,
                _backendRouter: router,
                _probeCoordinator: new ProbeCoordinator(),
                _context: { workspaceState: { get: () => "" } },
                _commandContext: () => ({ cwd: "/mock-ws" }),
                _elfService: { load: async () => elfResult, ready: async () => elfResult },
                _elfView: { prepareLayouts: async () => {} },
                readElfSymbols: () => elfResult,
                _debugBridge: {
                    replBusy: false,
                    activeSession: null,
                    agentStatus: () => ({ state: "none", epoch: 0 }),
                    canWrite: false
                },
                debugLaunch: { starting: false, liveSession: () => null, managedServer: null },
                _sampling: {
                    running: false,
                    starting: false,
                    closing: false,
                    exitUnconfirmed: false,
                    session: null,
                    runtimeReadRanges: (items) => items
                },
                _probeConnectionService: {
                    assertCurrent() {},
                    recordSuccess: async () => assert.fail("mock-third must not record OpenOCD connection success")
                },
                _resolveOpenOcdPath: async () => assert.fail("mock-third must not resolve OpenOCD"),
                _firmwareRecord: { check: () => ({ status: "matched" }), warning: () => null },
                _writeAuthorization: {
                    authorize: () => ({ authorized: true, mode: "once", remember: false }),
                    isTrusted: () => false
                }
            };
            const agentOps = new AgentOperations(host, {
                vscode,
                ManagedOpenOcdSession: class {
                    constructor() {
                        assert.fail("mock-third must not construct ManagedOpenOcdSession");
                    }
                },
                clock: new FakeClock()
            });
            const writes = new WriteExecution(host, { vscode, clock: new FakeClock() });
            host._agentOps = agentOps;
            host._writes = writes;

            const discovered = await agentOps.discoverProject();
            assert.strictEqual(discoverCalls, 1);
            assert.strictEqual(discovered.backend, "mock-third");

            const fault = await agentOps.readFault();
            assert.strictEqual(faultCalls, 1);
            assert.strictEqual(fault.backend, "mock-third");
            assert.strictEqual(fault.functions.length, 1);
            assert.strictEqual(host._probeCoordinator.anyActive(), false);

            const writeResult = await writes.writeAgentVariables({
                values: [{ name: "g_speed", value: 42 }]
            });
            assert.strictEqual(tempPrepareCalls >= 1, true);
            assert.strictEqual(tempSessionStarts >= 1, true);
            assert.strictEqual(tempSessionStops, tempSessionStarts);
            assert.strictEqual(writeTransportCalls, 1);
            assertFields(writeResult.results[0], { written: 42, verified: true });
            assert.strictEqual(host._probeCoordinator.anyActive(), false);
        }
    );

    await scenario(
        "Backend descriptor picker metadata validation and bounded detectConnectedBackends with FakeClock",
        async () => {
            const base = {
                id: "custom-probe",
                displayName: "Custom Probe",
                activationMode: "workspace-selected",
                transportKinds: ["usb"],
                resolveCapabilities: () => ({}),
                facets: {}
            };
            throwsCode(() => validateBackendDescriptor({ ...base, showInBackendPicker: "yes" }), "BACKEND_INVALID");
            throwsCode(
                () =>
                    validateBackendDescriptor({
                        ...base,
                        activationMode: "explicit-external",
                        showInBackendPicker: true
                    }),
                "BACKEND_INVALID"
            );
            throwsCode(() => validateBackendDescriptor({ ...base, pickerPriority: NaN }), "BACKEND_INVALID");
            throwsCode(() => validateBackendDescriptor({ ...base, probeSpecific: 1 }), "BACKEND_INVALID");
            throwsCode(() => validateBackendDescriptor({ ...base, defaultRecommended: "true" }), "BACKEND_INVALID");
            throwsCode(
                () =>
                    validateBackendDescriptor({
                        ...base,
                        facets: { discovery: { detectConnectedHardware: "nope" } }
                    }),
                "BACKEND_INVALID"
            );

            const validatedSpecific = validateBackendDescriptor({ ...base, probeSpecific: true });
            assert.strictEqual(validatedSpecific.descriptionKey, "backend.specificProbesOnly");
            assert.strictEqual(validatedSpecific.showInBackendPicker, true);

            // Timeout, error isolation, inflight deduplication, and cached system inventory fallback.
            const clock = new FakeClock();
            const registry = new BackendRegistry();
            let scanCalls = 0;
            let hangingCalls = 0;
            let releaseHanging;
            registry.register({
                id: "openocd",
                displayName: "OpenOCD",
                activationMode: "workspace-selected",
                defaultRecommended: true,
                priority: 100,
                transportKinds: ["usb"],
                resolveCapabilities: () => ({}),
                facets: {}
            });
            registry.register({
                id: "hanging-dap",
                displayName: "Hanging DAP",
                activationMode: "workspace-selected",
                probeSpecific: true,
                priority: 95,
                transportKinds: ["serial"],
                resolveCapabilities: () => ({}),
                facets: {
                    discovery: {
                        detectConnectedHardware: () =>
                            new Promise((resolve) => {
                                hangingCalls++;
                                releaseHanging = () => resolve(true);
                            })
                    }
                }
            });
            registry.register({
                id: "throwing-dap",
                displayName: "Throwing DAP",
                activationMode: "workspace-selected",
                probeSpecific: true,
                priority: 94,
                transportKinds: ["usb"],
                resolveCapabilities: () => ({}),
                facets: {
                    discovery: {
                        detectConnectedHardware: async () => {
                            throw new Error("probe crash");
                        }
                    }
                }
            });
            registry.register({
                id: "usb-overlay-dap",
                displayName: "USB Overlay DAP",
                activationMode: "auto-overlay",
                overlayTargets: ["openocd"],
                showInBackendPicker: true,
                probeSpecific: true,
                priority: 120,
                pickerPriority: 93,
                transportKinds: ["usb"],
                resolveCapabilities: () => ({}),
                facets: {
                    discovery: {
                        detectConnectedHardware: async (ctx) => {
                            const inv = await ctx.getSystemInventory();
                            return Boolean(inv?.devices?.some((d) => d.id === "cached-usb"));
                        }
                    }
                }
            });
            const router = new BackendRouter({ registry, clock });
            assertColumn(router.listPickerBackends(), "id", [
                "openocd",
                "hanging-dap",
                "throwing-dap",
                "usb-overlay-dap"
            ]);

            // Slow USB scan times out at 500ms and falls back to cachedSystemInventory; hanging-dap times out at 800ms.
            const detectPromise1 = router.detectConnectedBackends({
                timeoutMs: 800,
                cachedSystemInventory: { available: true, devices: [{ id: "cached-usb" }] },
                scanSystemInventory: () => {
                    scanCalls++;
                    return new Promise(() => {});
                }
            });
            // Concurrent call shares the inflight hanging-dap job rather than starting a second one.
            const detectPromise2 = router.detectConnectedBackends({
                timeoutMs: 800,
                cachedSystemInventory: { available: true, devices: [{ id: "cached-usb" }] }
            });
            await clock.advance(500);
            await clock.advance(300);
            const [res1, res2] = await Promise.all([detectPromise1, detectPromise2]);
            assert.deepStrictEqual(res1, ["usb-overlay-dap"]);
            assert.deepStrictEqual(res2, ["usb-overlay-dap"]);
            assert.strictEqual(scanCalls, 1);
            assert.strictEqual(hangingCalls, 1);
            releaseHanging?.();
            await Promise.resolve();

            // XR-DAP usb:<serial> spec checks inventory presence; tcp/serial explicit spec reports connected.
            let xrdapSpec = "usb:XRobot-XRDAP-99";
            const xrHost = { _sampling: { session: null }, _resolvedProbeConnection: null };
            const xrBackend = createXrDapBackend(xrHost, {
                vscode: {
                    workspace: {
                        getConfiguration: () => ({
                            get: (k, f) => (k === "xrdap.spec" ? xrdapSpec : f)
                        })
                    }
                },
                isNativeAvailable: () => true
            });
            assert.strictEqual(
                await xrBackend.facets.discovery.detectConnectedHardware({
                    systemInventory: { available: true, devices: [] }
                }),
                false
            );
            assert.strictEqual(
                await xrBackend.facets.discovery.detectConnectedHardware({
                    systemInventory: {
                        available: true,
                        devices: [{ family: "cmsis-dap", serial: "XRobot-XRDAP-99" }]
                    }
                }),
                true
            );
            xrdapSpec = "tcp:192.168.1.9:3241";
            assert.strictEqual(
                await xrBackend.facets.discovery.detectConnectedHardware({
                    systemInventory: { available: true, devices: [] }
                }),
                true
            );
            xrdapSpec = "";
            xrHost._resolvedProbeConnection = { selectionIdentity: { kind: "tcp", endpoint: "xrdap-1a2b.local:3241" } };
            assert.strictEqual(
                await xrBackend.facets.discovery.detectConnectedHardware({
                    systemInventory: { available: true, devices: [] }
                }),
                true
            );
        }
    );

    await scenario(
        "OpenOCD backend normalizes dapPowerDownOnExit and emits live.dcacheEnabled startup notice",
        async () => {
            const { createOpenOcdBackend } = require("../src/backends/openocd");
            const backend = createOpenOcdBackend(
                {},
                {
                    vscode: {
                        workspace: { getConfiguration: () => ({ get: (_k, fallback) => fallback }) }
                    }
                }
            );
            assert(backend.settingKeys.includes("dapPowerDownOnExit"));
            assert.strictEqual(backend.normalizeSetting("dapPowerDownOnExit", true), true);
            assert.strictEqual(backend.normalizeSetting("dapPowerDownOnExit", false), false);
            throwsCode(() => backend.normalizeSetting("dapPowerDownOnExit", "yes"), "DAP_POWER_DOWN_INVALID");
            assert.deepStrictEqual(
                backend.facets.sampling.startupNotices({ stats: () => ({ dcacheEnabled: false }) }),
                []
            );
            assert.deepStrictEqual(
                backend.facets.sampling.startupNotices({ stats: () => ({ dcacheEnabled: true, dcacheSizeKb: 16 }) }),
                [{ key: "live.dcacheEnabled" }]
            );
        }
    );

    await scenario(
        "Allow-listed openocdFlashPreset validates target scope, precedes target script, and binds identity",
        async () => {
            const { createOpenOcdBackend } = require("../src/backends/openocd");
            const { buildOpenOcdConfigArgs, normalizeOpenOcdFlashPreset } = require("../src/hardware/openocdLaunch");
            const { connectionIdentity, resolveProbeConnection } = require("../src/hardware/probeConnection");
            const { fingerprint } = require("../src/flashAuthorization");
            const backend = createOpenOcdBackend(
                {},
                { vscode: { workspace: { getConfiguration: () => ({ get: (_k, fallback) => fallback }) } } }
            );
            assert(backend.settingKeys.includes("openocdFlashPreset"));
            assert.strictEqual(backend.normalizeSetting("openocdFlashPreset", "quadspi"), "quadspi");
            assert.strictEqual(backend.normalizeSetting("openocdFlashPreset", ""), "");
            throwsCode(() => normalizeOpenOcdFlashPreset("arbitrary; shutdown"), "OPENOCD_FLASH_PRESET_INVALID");
            throwsCode(() => normalizeOpenOcdFlashPreset(true), "OPENOCD_FLASH_PRESET_INVALID");

            const makeLaunch = (target) => ({
                scriptsRoot: "/scripts",
                probePath: "/scripts/interface/cmsis-dap.cfg",
                targetPath: `/scripts/target/${target}`
            });
            const plain = buildOpenOcdConfigArgs(makeLaunch("stm32f4x.cfg"), "swd", {});
            assert.deepStrictEqual(
                plain,
                buildOpenOcdConfigArgs(makeLaunch("stm32f4x.cfg"), "swd", { openocdFlashPreset: "" })
            );

            const f4 = buildOpenOcdConfigArgs(makeLaunch("stm32f4x.cfg"), "swd", { openocdFlashPreset: "quadspi" });
            assert.ok(
                f4.indexOf("set QUADSPI 1") > 0 &&
                    f4.indexOf("set QUADSPI 1") < f4.indexOf("/scripts/target/stm32f4x.cfg")
            );

            const h7 = buildOpenOcdConfigArgs(makeLaunch("stm32h7x.cfg"), "swd", {
                openocdFlashPreset: "dual_bank+octospi1+octospi2"
            });
            const h7TargetIdx = h7.indexOf("/scripts/target/stm32h7x.cfg");
            for (const cmd of ["set DUAL_BANK 1", "set OCTOSPI1 1", "set OCTOSPI2 1"]) {
                assert.ok(h7.indexOf(cmd) > 0 && h7.indexOf(cmd) < h7TargetIdx, cmd);
            }

            const max = buildOpenOcdConfigArgs(makeLaunch("max32690.cfg"), "swd", { openocdFlashPreset: "max32_qspi" });
            assert.ok(
                max.indexOf("set MAX32_QSPI_ENABLE 1") > 0 &&
                    max.indexOf("set MAX32_QSPI_ENABLE 1") < max.indexOf("/scripts/target/max32690.cfg")
            );

            throwsCode(
                () => buildOpenOcdConfigArgs(makeLaunch("stm32f1x.cfg"), "swd", { openocdFlashPreset: "quadspi" }),
                "OPENOCD_FLASH_PRESET_INVALID"
            );
            throwsCode(
                () => buildOpenOcdConfigArgs(makeLaunch("stm32f4x.cfg"), "swd", { openocdFlashPreset: "octospi1" }),
                "OPENOCD_FLASH_PRESET_INVALID"
            );
            throwsCode(
                () =>
                    resolveProbeConnection({
                        probe: "cmsis-dap.cfg",
                        target: "stm32f4x.cfg",
                        openocdFlashPreset: "max32_qspi"
                    }),
                "OPENOCD_FLASH_PRESET_INVALID"
            );

            assert.notDeepStrictEqual(
                connectionIdentity({ probe: "cmsis-dap.cfg", target: "stm32f4x.cfg" }),
                connectionIdentity({ probe: "cmsis-dap.cfg", target: "stm32f4x.cfg", openocdFlashPreset: "quadspi" })
            );
            const basePlan = {
                backendId: "openocd",
                operation: "flash.execute",
                elf: { path: "/w/app.elf", sha256: "abc" },
                transport: "swd",
                probeSerial: "1234",
                adapterSpeedKhz: 0,
                target: "stm32h7x.cfg",
                probe: "cmsis-dap.cfg",
                openocd: "/bin/openocd"
            };
            assert.notStrictEqual(fingerprint(basePlan), fingerprint({ ...basePlan, openocdFlashPreset: "octospi1" }));
        }
    );

    await scenario(
        "SPI router enforces prepared target overlays, external-gdb routing, contributor discovery guards, and AgentFlashService.plan",
        async () => {
            const fs = require("fs");
            const os = require("os");
            const path = require("path");
            const { minimalElf } = require("./helpers/elf-fixture");
            const { AgentFlashService } = require("../src/services/agentFlashService");
            const { ProbeCoordinator } = require("../src/probeCoordinator");
            const { ConnectedProbes } = require("../src/services/connectedProbes");

            const reg = new BackendRegistry();
            let overlayCalls = 0;
            let contributorRefreshes = 0;
            let busy = false;
            const events = [];
            reg.register({
                id: "openocd",
                displayName: "OpenOCD",
                activationMode: "workspace-selected",
                transportKinds: ["usb"],
                facets: {
                    discovery: { listPassiveProbes: async () => ({ available: true, devices: [] }) },
                    driver: {
                        isSupported: () => true,
                        service: () => ({ ensure: async () => ({}), restore: async () => ({}) }),
                        reconcileInventory: (inv) => inv
                    },
                    flash: {
                        supportsAgentFlash: true,
                        prepareAgentRequest: async (p) => ({ target: p.target || "stm32f4x.cfg" }),
                        prepareAgentIdentity: async () => ({}),
                        executeAgentFlash: async () => ({ verified: true }),
                        download: async () => ({})
                    }
                }
            });
            reg.register({
                id: "custom-probe",
                displayName: "Custom Probe",
                activationMode: "workspace-selected",
                transportKinds: ["tcp"],
                facets: {
                    discovery: {
                        listPassiveProbes: async () => ({ available: true, devices: [] }),
                        refreshDiscovery: async () => {
                            contributorRefreshes++;
                            return true;
                        }
                    },
                    flash: {
                        supportsAgentFlash: true,
                        prepareAgentRequest: async (p) => ({ target: p.target || "CUSTOM_MCU", probe: "tcp-bridge" }),
                        prepareAgentIdentity: async () => ({}),
                        executeAgentFlash: async () => ({ verified: true }),
                        download: async () => ({})
                    }
                }
            });
            reg.register({
                id: "accel-overlay",
                displayName: "Accelerator",
                activationMode: "auto-overlay",
                overlayTargets: ["openocd"],
                transportKinds: ["usb"],
                facets: {
                    sampling: {
                        isOverlayWriteIdentity: (id) => Boolean(id && id.accelTag),
                        adoptTemporaryWriteConnection: async (prep) => ({ ...prep, accelTag: true })
                    },
                    chipInfo: {
                        canHandle: () => false,
                        tryWithPreparedTarget: async (opts, { task }) => {
                            overlayCalls++;
                            return task({ options: opts, readChipInfo: async () => ({ via: "overlay" }) });
                        }
                    }
                }
            });
            reg.register({
                id: "external-gdb",
                displayName: "External GDB",
                activationMode: "explicit-external",
                transportKinds: ["tcp"],
                resolveCapabilities: () => ({ dataBreakpoints: { state: "available" } }),
                facets: {
                    debug: {
                        mode: "external-gdb",
                        capabilities: { dataBreakpoints: true, requiresStopEpoch: true, supportsRestart: false },
                        matchesConfiguration: (cfg) => cfg?.servertype === "external",
                        matchesSession: (sess) => sess?.configuration?.servertype === "external",
                        service: () => ({ active: true, assertPhysicalAvailable: () => {} })
                    }
                }
            });

            let activeId = "openocd";
            const router = new BackendRouter({
                registry: reg,
                getConfig: () => ({ get: (k, f) => (k === "backend" ? activeId : f) }),
                isBusy: () => busy
            });

            // 1. Target overlay applies to openocd, NEVER to custom-probe.
            const openocdPrimary = reg.get("openocd");
            const customPrimary = reg.get("custom-probe");
            const hit = await router.runWithPreparedTargetOverlay(
                "chipInfo",
                openocdPrimary,
                { target: "stm32" },
                { task: (s) => s.readChipInfo(), fallback: () => ({ via: "fallback" }) }
            );
            assert.deepStrictEqual(hit, { via: "overlay" });
            assert.strictEqual(overlayCalls, 1);

            const skipped = await router.runWithPreparedTargetOverlay(
                "chipInfo",
                customPrimary,
                { target: "stm32" },
                { task: () => ({ via: "overlay" }), fallback: () => ({ via: "fallback" }) }
            );
            assert.deepStrictEqual(skipped, { via: "fallback" });
            assert.strictEqual(overlayCalls, 1);

            assert.strictEqual(router.isOverlayWriteIdentity({ accelTag: true }), true);
            assert.strictEqual((await router.resolveTemporaryWriteOverlay(openocdPrimary, { a: 1 })).accelTag, true);

            // 2. External backend helpers route through explicit-external descriptor.
            assert.strictEqual(
                router.findExternalBackendForConfiguration({ servertype: "external" })?.id,
                "external-gdb"
            );
            assert.strictEqual(router.findExternalBackendForConfiguration({ servertype: "openocd" }), null);
            assert.strictEqual(
                router.findExternalBackendForSession({ configuration: { servertype: "external" } })?.id,
                "external-gdb"
            );
            assert.strictEqual(router.externalFeatureAvailable("dataBreakpoints"), true);

            // 3. Contributor discovery skips when busy or backend switch is pending.
            assert.strictEqual(await router.refreshContributorDiscovery(), true);
            assert.strictEqual(contributorRefreshes, 1);
            busy = true;
            assert.strictEqual(await router.refreshContributorDiscovery(), false);
            assert.strictEqual(contributorRefreshes, 1);
            activeId = "custom-probe";
            assert.strictEqual(await router.refreshContributorDiscovery(), false);
            busy = false;
            assert.strictEqual(router.activeBackend().id, "custom-probe");

            // 4. ConnectedProbes.changeDriver rejects via facets.driver on backends without driver facet.
            const coordinator = new ProbeCoordinator();
            const l = coordinator.tryAcquire("targetScan");
            assert.ok(l);
            assert.strictEqual(coordinator.tryAcquire("targetScan"), null);
            l.release();
            const cpHost = {
                _backendRouter: router,
                _probeCoordinator: coordinator,
                _notices: { clear: () => {} },
                _assertConnectionEditable: () => {},
                _externalDebug: { assertPhysicalAvailable: () => {} }
            };
            const cp = new ConnectedProbes(cpHost, { vscode: {}, listProbes: async () => ({ devices: [] }) });
            await rejectsCode(cp.changeDriver("winusb"), "BACKEND_UNSUPPORTED");

            // 5. AgentFlashService.plan routes generic custom SPI flash backend cleanly without OpenOCD.
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ep-plan-"));
            try {
                const elf = path.join(tmp, "app.elf");
                fs.writeFileSync(elf, minimalElf());
                const afs = new AgentFlashService({
                    getConfig: () => ({ backend: "custom-probe", elf }),
                    cwd: () => tmp,
                    getBackendRouter: () => router
                });
                const plan = await afs.plan({ elf });
                assert.strictEqual(plan.ready, true);
                assert.strictEqual(plan.backend, "custom-probe");
                assert.strictEqual(plan.usesOpenOcdScripts, false);
                assert.strictEqual(plan.target, "CUSTOM_MCU");
                assert.strictEqual(plan.probe, "tcp-bridge");
                assert.ok(events.length === 0);
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    );

    console.log("Hardware backend contract and decoupling tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
