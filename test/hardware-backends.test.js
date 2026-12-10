"use strict";

const assert = require("assert");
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
    normalizeConnectionIdentity,
    normalizeSamplingLimits,
    normalizeSessionCapabilities,
    normalizeTelemetryMetrics,
    validateBackendDescriptor
} = require("../src/backends/contract");
const { BackendRegistry } = require("../src/backends/registry");
const { BackendRouter } = require("../src/backends/router");
const {
    registerWorkerSessionFactory,
    unregisterWorkerSessionFactory,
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
            assert.strictEqual(ipv4.port, 3333);
            assert.strictEqual(ipv4.endpoint, "tcp:192.168.1.42:3333");
            assert.strictEqual(ipv4.anonymous, true);
            assert.strictEqual(ipv4.linkProfile.highLatency, true);
            assert.strictEqual(ipv4.linkProfile.allowAutoClockBoost, false);
            assert.strictEqual(ipv4.linkProfile.defaultRpcTimeoutMs, 5000);

            const mdns = normalizeEndpoint({
                transportKind: "tcp",
                host: "dap-bridge.local",
                port: 4444,
                discoverySource: "mdns",
                serial: "WIFI-001",
                tls: true
            });
            assert.strictEqual(mdns.endpoint, "tcp:dap-bridge.local:4444");
            assert.strictEqual(mdns.mdns, true);
            assert.strictEqual(mdns.anonymous, false);
            assert.strictEqual(mdns.tls, true);

            const ipv6 = parseTcpTarget("[fe80::1]:2331");
            assert.strictEqual(ipv6.host, "fe80::1");
            assert.strictEqual(ipv6.port, 2331);
            assert.strictEqual(ipv6.formatted, "[fe80::1]:2331");

            const serial = normalizeEndpoint({
                transportKind: "serial",
                path: "COM7",
                baudRate: 921600,
                discoverySource: "serial"
            });
            assert.strictEqual(serial.path, "COM7");
            assert.strictEqual(serial.baudRate, 921600);
            assert.strictEqual(serial.endpoint, "serial:COM7");
            assert.strictEqual(serial.linkProfile.highLatency, true);
            assert.strictEqual(serial.linkProfile.defaultRpcTimeoutMs, 5000);

            const usb = normalizeEndpoint({
                transportKind: "usb",
                serial: "066EFF1234",
                deviceId: "usb:0483:3748:066EFF1234"
            });
            assert.strictEqual(usb.anonymous, false);
            assert.strictEqual(usb.linkProfile.highLatency, false);
            assert.strictEqual(usb.linkProfile.allowAutoClockBoost, true);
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
                assert.throws(() => normalizeEndpoint(bad), { code: "ENDPOINT_INVALID" });
            }
        }
    );

    await scenario(
        "Connection identity, limits, session capabilities, telemetry metrics and descriptor validation",
        () => {
            const anonTcp = normalizeConnectionIdentity({
                backendId: "wifi-dap",
                transportKind: "tcp",
                endpoint: "10.0.0.5:3333",
                target: "stm32h7"
            });
            assert.strictEqual(anonTcp.anonymous, true);

            const trustedTcp = normalizeConnectionIdentity({
                backendId: "wifi-dap",
                transportKind: "tcp",
                endpoint: "10.0.0.5:3333",
                probeSerial: "WDAP-99",
                target: "stm32h7"
            });
            assert.strictEqual(trustedTcp.anonymous, false);

            const fastLimits = normalizeSamplingLimits({ maxFrequencyHz: 100000, maxClockKhz: 50000 });
            assert.strictEqual(fastLimits.maxFrequencyHz, 100000);
            assert.strictEqual(fastLimits.maxClockKhz, 50000);
            assert.strictEqual(fastLimits.minIntervalMs, 0.01);

            const caps = normalizeSessionCapabilities({ batchedFrames: true, drainOnStop: true, rtt: false });
            assert.strictEqual(caps.batchedFrames, true);
            assert.strictEqual(caps.drainOnStop, true);
            assert.strictEqual(caps.rtt, false);
            assert.strictEqual(caps.runtimeRead, true);

            const metrics = normalizeTelemetryMetrics([
                { id: "usb", label: "USB", value: "12.4 MB/s", inline: true, severity: "ok" },
                { id: "bad", label: "", value: "ignored" },
                { id: "drop", label: "Drops", value: 3, severity: "invalid-sev" }
            ]);
            assert.strictEqual(metrics.length, 2);
            assert.strictEqual(metrics[0].inline, true);
            assert.strictEqual(metrics[1].severity, "info");

            assert.throws(() => validateBackendDescriptor({ id: "Bad_ID" }));
            assert.throws(() =>
                validateBackendDescriptor({
                    id: "bad-mode",
                    displayName: "Bad",
                    activationMode: "invalid",
                    transportKinds: ["usb"]
                })
            );
            assert.throws(() =>
                validateBackendDescriptor({
                    id: "bad-facet",
                    displayName: "Bad",
                    activationMode: "workspace-selected",
                    transportKinds: ["usb"],
                    facets: { unknownFacet: {} }
                })
            );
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
            assert.strictEqual(pendingStatus.backend, "openocd");
            assert.strictEqual(pendingStatus.requestedBackend, "probe-rs");
            assert.strictEqual(pendingStatus.pending, true);
            assert.strictEqual(pendingStatus.generation, gen0 + 1);
            assert.strictEqual(cleared, 1);
            assert.strictEqual(pendingStatus.capabilities.sampling.state, "blocked");
            assert.strictEqual(pendingStatus.capabilities.sampling.reason, "backend.switchPending");
            assert.throws(() => router.assertAvailable("sampling"), { code: "PROBE_CONFIGURATION_BUSY" });
            assert.throws(() => router.assertGeneration(gen0), { code: "PROBE_CONFIGURATION_CHANGED" });

            // Once idle: active backend settles to probe-rs and capability matrix reflects it.
            busy = false;
            const settled = router.status();
            assert.strictEqual(settled.backend, "probe-rs");
            assert.strictEqual(settled.pending, false);
            assert.strictEqual(settled.capabilities.sampling.state, "available");
            assert.strictEqual(settled.capabilities.targetControl.state, "unsupported");
            assert.throws(() => router.assertAvailable("targetControl"), { code: "BACKEND_UNSUPPORTED" });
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
            assert.deepStrictEqual(
                endpoints.map((e) => e.endpoint),
                ["tcp:192.168.10.20:3333", "tcp:wifi-probe.local:4444"]
            );
        }
    );

    await scenario(
        "samplingWorker dispatches custom factory, batches onSampleFrames, drains on stop, and rejects unsupported methods",
        async () => {
            const factoryId = "mock-fast-overlay";
            const deliveredEvents = [];
            let invalidatedBacklog = null;
            registerWorkerSessionFactory(factoryId, (_options, handlers) => ({
                capabilities: { batchedFrames: true, drainOnStop: true, rtt: false, write: false },
                limits: { maxFrequencyHz: 50000, maxClockKhz: 50000 },
                start: async () => {
                    handlers.onSampleFrames(
                        [
                            { t: 100, samples: [{ name: "v", bytes: new Uint8Array([1, 0, 0, 0]) }] },
                            { t: 101, samples: [{ name: "v", bytes: new Uint8Array([2, 0, 0, 0]) }] }
                        ],
                        { graphNames: ["v"], sidebarNames: [] }
                    );
                },
                setSamplingPlan: () => {},
                setIntervalMs: () => {},
                setSamplingEnabled: () => {},
                invalidateTarget: (clearBacklog) => {
                    invalidatedBacklog = clearBacklog;
                },
                stop: async () => {
                    handlers.onSampleFrames(
                        [{ t: 102, samples: [{ name: "v", bytes: new Uint8Array([3, 0, 0, 0]) }] }],
                        { graphNames: ["v"], sidebarNames: [] }
                    );
                    return true;
                },
                stats: () => ({ actualHz: 10000, telemetryMetrics: [{ id: "q", label: "Queue", value: "0%" }] })
            }));

            try {
                const port = createFakeWorkerPort();
                samplingWorker.run(port, { backendId: factoryId }, (opts, handlers) =>
                    createWorkerSession(opts, handlers)
                );

                port.emitHost({ id: 1, method: "start", args: [] });
                await new Promise((resolve) => setImmediate(resolve));
                const startResp = port.sent.find((m) => m.id === 1);
                assert.ok(startResp && !startResp.error);
                assert.strictEqual(startResp.state.capabilities.drainOnStop, true);
                assert.strictEqual(startResp.state.limits.maxFrequencyHz, 50000);

                // Unsupported optional method returns BACKEND_UNSUPPORTED.
                port.emitHost({ id: 2, method: "rttControl", args: [{ operation: "start" }] });
                await new Promise((resolve) => setImmediate(resolve));
                const rttResp = port.sent.find((m) => m.id === 2);
                assert.ok(rttResp && rttResp.error);
                assert.strictEqual(rttResp.error.code, "BACKEND_UNSUPPORTED");

                // invalidateTarget forwards clearBacklog boolean.
                port.emitHost({ id: 3, method: "invalidateTarget", args: [true] });
                await new Promise((resolve) => setImmediate(resolve));
                assert.strictEqual(invalidatedBacklog, true);

                // Stop drains pending frames and waits for host ack before resolving stop.
                port.emitHost({ id: 4, method: "stop", args: [] });
                await new Promise((resolve) => setImmediate(resolve));
                assert.strictEqual(
                    port.sent.find((m) => m.id === 4),
                    undefined,
                    "stop waits for drain ack"
                );
                port.emitHost({ ack: true });
                await new Promise((resolve) => setImmediate(resolve));
                port.emitHost({ ack: true });
                await new Promise((resolve) => setImmediate(resolve));
                const stopResp = port.sent.find((m) => m.id === 4);
                assert.ok(stopResp && !stopResp.error && stopResp.result === true);
                for (const msg of port.sent.filter((m) => m.event === "samples")) {
                    for (const entry of msg.batch || []) deliveredEvents.push(...(entry.frames || []));
                }
                assert.deepStrictEqual(
                    deliveredEvents.map((f) => f.t),
                    [100, 101, 102]
                );
            } finally {
                unregisterWorkerSessionFactory(factoryId);
            }
        }
    );

    await scenario(
        "LiveWatchController automatically falls back from overlay to primary on recoverable overlay error and processes batched frames",
        async () => {
            const registry = new BackendRegistry();
            const startedBackends = [];

            registry.register({
                id: "openocd",
                displayName: "OpenOCD",
                activationMode: "workspace-selected",
                priority: 100,
                transportKinds: ["usb"],
                resolveCapabilities: () => ({}),
                facets: {
                    sampling: {
                        limits: () => DEFAULT_SAMPLING_LIMITS,
                        prepareOptions: async () => ({
                            backendId: "openocd",
                            probe: "cmsis-dap.cfg",
                            target: "stm32f4x.cfg"
                        }),
                        createSession: (options, handlers) => ({
                            options,
                            backendId: "openocd",
                            setSamplingPlan: () => {},
                            setIntervalMs: () => {},
                            setSamplingEnabled: () => {},
                            setDeliveryHold: () => {},
                            stats: () => ({ actualHz: 50 }),
                            start: async () => {
                                startedBackends.push("openocd");
                                handlers.onSampleFrames(
                                    [
                                        { t: 10, samples: [{ name: "x", bytes: new Uint8Array([1, 0, 0, 0]) }] },
                                        { t: 20, samples: [{ name: "x", bytes: new Uint8Array([2, 0, 0, 0]) }] }
                                    ],
                                    { graphNames: ["x"], sidebarNames: [] }
                                );
                            },
                            stop: async () => true
                        })
                    }
                }
            });
            registry.register({
                id: "fast-overlay",
                displayName: "Fast Overlay",
                activationMode: "auto-overlay",
                priority: 200,
                transportKinds: ["usb"],
                resolveCapabilities: () => ({}),
                facets: {
                    sampling: {
                        isAvailable: () => true,
                        limits: () => ({ maxFrequencyHz: 10000, maxClockKhz: 50000 }),
                        canHandle: () => true,
                        fallbackErrorCodes: ["OVERLAY_FALLBACK"],
                        prepareOptions: async () => ({ backendId: "fast-overlay" }),
                        createSession: (options) => ({
                            options,
                            backendId: "fast-overlay",
                            setSamplingPlan: () => {},
                            setIntervalMs: () => {},
                            setSamplingEnabled: () => {},
                            stats: () => ({}),
                            start: async () => {
                                startedBackends.push("fast-overlay");
                                throw backendError("OVERLAY_FALLBACK", "probe firmware does not support fast mode");
                            },
                            stop: async () => true
                        })
                    }
                }
            });

            const { controller, decodedCalls } = samplingFixture(registry);
            await controller.start(undefined, 100, "graph", false);
            assert.deepStrictEqual(startedBackends, ["fast-overlay", "openocd"]);
            assert.strictEqual(controller.session.options.backendId, "openocd");
            assert.strictEqual(controller.session.options.overlayFallbackFailed, true);
            assert.strictEqual(controller.status().source, "openocd");
            assert.strictEqual(controller.status().limits.maxFrequencyHz, 10000);
            assert.strictEqual(decodedCalls.length, 2);
            await controller.stop();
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
                        await assert.rejects(controller.start(), { code: "PROBE_EXIT_UNCONFIRMED" });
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

    await scenario(
        "An overlay starts without OpenOCD probe discovery and releases the probe even if the history flush fails",
        async () => {
            const registry = new BackendRegistry();
            registry.register(samplingDescriptor("openocd", () => assert.fail("the primary was selected")));
            registry.register(
                samplingDescriptor(
                    "stream",
                    (options) => mockSession(options, { capabilities: { drainOnStop: true } }),
                    "auto-overlay"
                )
            );
            const { host, controller } = samplingFixture(registry);
            await host._context.workspaceState.update(CACHE_KEYS.debugger, undefined);
            await host._context.workspaceState.update(CACHE_KEYS.mcuCore, undefined);
            host._probeConnectionService.resolveProbe = () => assert.fail("overlay start attempted OpenOCD discovery");
            await controller.start();
            host._historyFeed.flushPending = async () => {
                throw Error("history flush failed");
            };
            await assert.rejects(controller.stop(), /history flush failed/);
            assert.strictEqual(controller.session, null);
            assert.strictEqual(controller.exitUnconfirmed, false);
            assert.strictEqual(host._probeCoordinator.anyActive(), false);
        }
    );

    await scenario(
        "RttController works with a pluggable push-stream IRttTransport and reports requiresSharedSampling",
        async () => {
            const clock = new FakeClock(1000);
            const received = [];
            let emitStreamData = null;
            let closed = false;
            const customTransport = {
                kind: "native-stream",
                supportsStallWatchdog: false,
                maxChannels: 8,
                servers: () => [],
                isChannelConnected: () => true,
                allReceiversReady: () => true,
                startBlock: async () => ({
                    channels: { up: [{ index: 0, name: "Terminal", size: 1024 }], down: [{ index: 0, size: 64 }] }
                }),
                listChannels: async () => ({
                    channels: { up: [{ index: 0, name: "Terminal", size: 1024 }], down: [{ index: 0, size: 64 }] }
                }),
                openChannels: async (_session, { onOpened, onConnected, onData }) => {
                    onOpened({ servers: [] });
                    onConnected(0);
                    emitStreamData = (buf) => onData(0, buf);
                    return { servers: [] };
                },
                write: (_down, data) => Buffer.byteLength(String(data)),
                cancelTimers: () => {},
                close: async () => {
                    closed = true;
                }
            };

            const mockSession = { options: { backendId: "probe-rs" } };
            const host = createStubHost({
                _sampling: { running: true, session: mockSession },
                debugLaunch: { managedServer: null },
                readElfSymbols: () => ({ symbols: [{ name: "_SEGGER_RTT", address: 0x20000100, size: 48 }] })
            });
            const rtt = new RttController(host, {
                clock,
                transport: customTransport,
                rttSettings: () => ({ channels: [0], pollingIntervalMs: 10, encoding: "utf-8" }),
                onData: (ch) => received.push(rtt.read(ch))
            });

            assert.strictEqual(rtt.requiresSharedSampling(), false);
            await rtt.start({ origin: "user" });
            assert.strictEqual(rtt.state, "running");
            assert.strictEqual(rtt.requiresSharedSampling(), true);
            emitStreamData(Buffer.from("hello native rtt\n"));
            assert.strictEqual(received.length, 1);
            assert.strictEqual(received[0].data.toString("utf8"), "hello native rtt\n");
            assert.strictEqual(rtt.write(0, "ping\n"), 5);
            const previous = emitStreamData;
            await rtt.stop();
            assert.strictEqual(closed, true);
            assert.strictEqual(rtt.requiresSharedSampling(), false);
            await rtt.start();
            previous(Buffer.from("previous"));
            assert.strictEqual(received.length, 1);
            emitStreamData(Buffer.from("current"));
            assert.strictEqual(rtt.read(0).data.toString(), "current");
            await rtt.stop();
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
                await assert.rejects(starting, { code: "PROBE_EXIT_UNCONFIRMED" });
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
            assert.throws(() => router.assertAvailable("typo"), { code: "BACKEND_UNSUPPORTED" });
            assert.throws(() => router.assertAvailable("faultRead"), { code: "BACKEND_BLOCKED" });
            await assert.rejects(runDownload(host, createStubVscode()), { code: "BACKEND_UNSUPPORTED" });
            assert.strictEqual(host._probeCoordinator.firstActive(), "liveWatch");
            const downloads = [];
            registry.register({
                id: "programmer",
                displayName: "Programmer",
                activationMode: "auto-overlay",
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
                await assert.rejects(agent.authorize({ operation }), { code: "BACKEND_UNSUPPORTED" });
                await assert.rejects(agent.execute({}, operation === "flash.verify"), { code: "BACKEND_UNSUPPORTED" });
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
            await assert.rejects(
                transport.startBlock(timeoutSession, {
                    block: { address: 0x20000000, size: 1024, exact: false },
                    pollingIntervalMs: 10,
                    isInterrupted: () => false
                }),
                { code: "RTT_SCAN_TIMEOUT" }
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
    assert.throws(() => registerWorkerSessionFactory("", () => {}), { code: "BACKEND_INVALID" });
    assert.throws(() => registerWorkerSessionFactory("bad-factory", /** @type {any} */ ("not-a-fn")), {
        code: "BACKEND_INVALID"
    });
    assert.throws(() => createWorkerSession({ backendId: "missing-worker" }, {}), { code: "BACKEND_NOT_FOUND" });
    assert.ok(createWorkerSession({ backendId: "probe-rs", native: {} }, {}));
    assert.ok(createWorkerSession({ backendId: "xrdap" }, {}));

    await runBackendContractSuite("openocd", (h, m) => createOpenOcdBackend(h, m), {
        host: defaultHost,
        modules: { vscode: defaultVscode },
        sampleEndpoints: [
            { transportKind: "usb", serial: "066EFF00", discoverySource: "usb" },
            { transportKind: "tcp", endpoint: "127.0.0.1:6666", discoverySource: "script" }
        ]
    });

    await runBackendContractSuite("probe-rs", (h, m) => createProbeRsBackend(h, m), {
        host: defaultHost,
        modules: { vscode: defaultVscode },
        sampleEndpoints: [{ transportKind: "usb", serial: "066EFF00", discoverySource: "usb" }]
    });

    await runBackendContractSuite("xrdap", (h, m) => createXrDapBackend(h, m), {
        host: defaultHost,
        modules: { vscode: defaultVscode },
        sampleEndpoints: [
            { transportKind: "tcp", endpoint: "192.168.1.25:3240", discoverySource: "manual" },
            { transportKind: "serial", endpoint: "serial:COM7", discoverySource: "serial" }
        ]
    });

    await runBackendContractSuite("external-gdb", (h, m) => createExternalGdbBackend(h, m), {
        host: defaultHost,
        modules: { vscode: defaultVscode },
        sampleEndpoints: [{ transportKind: "tcp", endpoint: "192.168.1.10:2331", discoverySource: "manual" }]
    });

    await scenario(
        "Built-in backend adapters implement health, discovery, connection identity and facets",
        async () => {
            const openocd = defaultRegistry.get("openocd");
            assert.deepStrictEqual(
                openocd.configFields().map((f) => f.labelKey),
                ["sb.selectDebugger", "sb.selectMcu"]
            );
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
            assert.strictEqual(decorated.__emberprobeExplicitDownloadSpeed, true);
            assert.strictEqual(decorated.__emberprobeBackendKind, "tcp");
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
            assert.deepStrictEqual(
                probeRs.configFields().map((f) => f.labelKey),
                ["native.chip"]
            );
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
            await assert.rejects(xrdap.facets.sampling.prepareOptions({ activeItems: oneItem }), {
                code: "XRDAP_UNSUPPORTED_PLAN"
            });
            const noOpenOcdXrDap = createXrDapBackend(
                { _backendRouter: { getBackend: () => null } },
                { vscode: createStubVscode({ "xrdap.spec": "usb:0" }) }
            );
            assert.deepStrictEqual(await noOpenOcdXrDap.facets.discovery.discoverEndpoints(), []);
            await assert.rejects(noOpenOcdXrDap.facets.sampling.prepareOptions({}), { code: "BACKEND_NOT_FOUND" });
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

    console.log("Hardware backend contract and decoupling tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
