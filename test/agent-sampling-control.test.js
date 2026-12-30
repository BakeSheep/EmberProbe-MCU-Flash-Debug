"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { loadProvider } = require("./helpers/load-provider");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { CACHE_KEYS } = require("../src/cacheKeys");
const { ChartHistoryService } = require("../src/services/chartHistoryService");
const { LiveWatchService } = require("../src/services/liveWatchService");
const { SamplingArchive } = require("../src/services/samplingArchive");
const elfSymbols = require("../src/elfSymbols");
const { decodeViewport } = require("../src/webview/liveWatch/chartTransport");
const { SamplingCoordinator } = require("../src/services/samplingCoordinator");
const { SamplingConfiguration } = require("../src/services/samplingConfiguration");
const { FakeClock } = require("./helpers/fake-clock");
const { fakeXrDap } = require("./helpers/fake-xrdap");
const { createAgentRoutes } = require("../src/services/agentRoutes");
const { XrDapSamplingSession } = require("../src/xrdapSession");
const { getXrDapNative } = require("../src/xrdapNative");
const { WriteAuthorization } = require("../src/writeAuthorization");
const { BackendRegistry } = require("../src/backends/registry");
const { BackendRouter } = require("../src/backends/router");
const { createOpenOcdBackend } = require("../src/backends/openocd");
const { createXrDapBackend } = require("../src/backends/xrdap");

class Session {
    constructor(options, handlers) {
        this.options = options;
        this.stopped = false;
        this.handlers = handlers;
    }
    setWatch(items) {
        this.items = items;
    }
    setIntervalMs(value) {
        this.intervalMs = value;
    }
    setSamplingEnabled(value) {
        this.enabled = value;
    }
    async start() {}
    async stop() {
        await Promise.resolve();
        this.stopped = true;
    }
}

function fixture(SessionClass = Session) {
    const config = new Map();
    const storage = new Map();
    const vscode = {
        debug: {},
        ConfigurationTarget: { Workspace: 2 },
        workspace: {
            getConfiguration: () => ({
                get: (key, fallback) => config.get(key) ?? fallback,
                update: async (key, value) => config.set(key, value)
            })
        }
    };
    const Provider = loadProvider(vscode, { "./liveWatch": { ManagedOpenOcdSession: SessionClass } });
    const provider = Object.create(Provider.prototype);
    const sidebar = [],
        chart = [];
    Object.assign(provider, {
        _context: {
            workspaceState: {
                get: (key, fallback) =>
                    storage.get(key) ?? fallback ?? (key.startsWith("mcu.preference.") ? undefined : "configured"),
                update: async (key, value) => storage.set(key, value)
            }
        },
        _probeCoordinator: new ProbeCoordinator(),
        _samplingCoordinator: new SamplingCoordinator(),
        _debugBridge: {
            hasSession: false,
            setIntent(value) {
                this.intentEnabled = value;
            },
            status() {
                return { mode: "debug-running-waiting", canRead: false, source: "dap" };
            }
        },
        _livePanels: new Map([["chart", { post: (message) => chart.push(message) }]]),
        _webviewView: { webview: { postMessage: (message) => sidebar.push(message) } },
        _resolveOpenOcdPath: async () => "fake-openocd",
        _probeConnectionService: {
            prepare: async (_options, interactive) => {
                provider.lastInteractive = interactive;
                return { probeSerial: "1234", adapterSpeedKhz: 100 };
            }
        },
        _resolveTclPort: async () => 6666,
        _commandContext: () => ({}),
        _t: (key) => key
    });
    Object.assign(provider._sampling, { intent: false, intervalMs: 100, consumers: new Set() });
    Object.assign(provider._sampling, {
        activeReadPlan: () => [{ name: "tick", address: 0x20000000, size: 4 }],
        treesClosed: () => false
    });
    require("../src/services/frontendSettings").bindFrontendSettings(vscode, provider._context.workspaceState);
    return { provider, sidebar, chart, config, vscode, storage };
}

async function testAgentTemporaryXrDap() {
    const actualNative = getXrDapNative();
    const available = actualNative.available;
    actualNative.available = true;
    try {
        for (const serial of [false, true]) {
            const { provider, config, vscode } = fixture(
                class {
                    constructor() {
                        assert.fail("Expected a native temporary session");
                    }
                }
            );
            const device = fakeXrDap();
            const registry = new BackendRegistry();
            registry.register(createOpenOcdBackend(provider, { vscode }));

            provider._resolveTclPort = async () => assert.fail("Native XR-DAP does not need a Tcl port");
            const clock = new FakeClock();
            const address = 0x20000000;
            const uid = 0x1fff7a10;
            device.word(0xe000ed00, 0x410fc241);
            device.word(uid, 0x1234);
            provider._debugBridge.agentStatus = () => ({ state: "none" });
            provider._agentOps.clock = clock;
            const Session = class extends XrDapSamplingSession {
                constructor(options, handlers) {
                    assert.equal(provider._probeCoordinator.isActive("agentRead"), true);
                    super({ ...options, native: device.probe, clock }, handlers);
                }
            };
            registry.register(createXrDapBackend(provider, { vscode, XrDapSamplingSession: Session }));
            provider._backendRouter = new BackendRouter({ registry });
            const connection = {
                probe: "cmsis-dap.cfg",
                target: "stm32f4x.cfg",
                transport: "swd",
                selectionIdentity: { kind: "usb", serial: "XRobot-XRDAP-temporary" }
            };
            if (serial) {
                delete connection.selectionIdentity.serial;
                connection.selection = { probe: "script-default" };
                config.set("xrdap.spec", "serial:COM7");
            }
            provider._probeConnectionService.prepare = async () => connection;
            provider._probeConnectionService.assertCurrent = () =>
                assert.equal(provider._probeCoordinator.isActive("agentRead"), true);
            provider._probeConnectionService.recordSuccess = async () => {};
            provider._probeConnectionService.runOpenOcd = async () => ({ exitCode: 0, openocdTail: ["EP_XRDAP_AP=1"] });
            provider._writeAuthorization = new WriteAuthorization(new Map(), { now: clock.now, ttlMs: 50 });
            provider._writes.prepareConnection = async () => ({ kind: "openocd", memoryAp: 1 });
            provider._writes.preparePlan = async (_values, _session, onResolved) =>
                onResolved({
                    elfResult: { elf: { path: "test.elf", sha256: "temp" } },
                    items: [
                        {
                            name: "tick",
                            requestedName: "tick",
                            type: "u32",
                            address,
                            value: 42,
                            bytes: [42, 0, 0, 0],
                            valueText: "42"
                        }
                    ]
                });
            const read = await provider._agentOps.withProbe(({ session }) =>
                session.readOnce([{ name: "tick", address, size: 4 }])
            );
            assert.equal(read[0].bytes.readUInt32LE(0), 0);
            assert.deepStrictEqual(
                device.calls.map(([kind]) => kind),
                ["open", "connect", "close"]
            );
            assert.equal(provider._probeCoordinator.anyActive(), false);

            const initial = await provider._writes.writeAgentVariables({});
            assert.equal(initial.confirmationRequired, true);
            assert.equal(initial.connection.memoryAp, 1);
            assert.equal(initial.connection.targetIdentity.cpuid, "410FC241");
            assert.equal(device.writeBatches.length, 0);
            assert.equal(provider._probeCoordinator.isActive("agentRead"), serial);
            if (serial) {
                assert.deepStrictEqual(initial.choices, ["once"]);
                await clock.advance(55);
                assert.equal(provider._probeCoordinator.anyActive(), false);
            } else {
                device.word(uid, 0x5678);
                await assert.rejects(provider._writes.writeAgentVariables({ confirmationId: initial.confirmationId }), {
                    code: "WRITE_CONFIRMATION_INVALID"
                });
                assert.equal(device.writeBatches.length, 0);
            }
            const approved = await provider._writes.writeAgentVariables({});
            const openedBefore = device.calls.filter(([kind]) => kind === "open").length;
            const result = await provider._writes.writeAgentVariables({ confirmationId: approved.confirmationId });
            assert.equal(result.results[0].verified, true);
            assert.equal(device.get(address, 4).readUInt32LE(0), 42);
            assert.equal(provider._probeCoordinator.anyActive(), false);
            assert.equal(device.calls.filter(([kind]) => kind === "open").length, openedBefore + (serial ? 0 : 1));
            assert.equal(device.writeBatches[0][0].ap, 1);
        }
    } finally {
        actualNative.available = available;
    }
}

(async () => {
    await scenario(
        "Agent temporary XR-DAP reads and writes keep the lease and verify the confirmed target",
        testAgentTemporaryXrDap
    );
    await scenario("XR-DAP failure releases the probe before OpenOCD reuses the prepared selection", async () => {
        const { getXrDapNative } = require("../src/xrdapNative");
        const native = getXrDapNative();
        const wasAvailable = native.available;
        const order = [];
        const targetCheck = { checkId: "chip", expected: { cpuid: "411FC271" } };
        const serial = "XRobot-XRDAP-serial";
        const fixtureSession = class extends Session {
            async start() {
                order.push(this.options.backend || "openocd");
                if (this.options.backend === "xrdap")
                    throw Object.assign(new Error("missing capability"), { code: "XRDAP_UNSUPPORTED_FIRMWARE" });
            }
            async stop() {
                order.push(`stop:${this.options.backend || "openocd"}`);
                return super.stop();
            }
        };
        const { provider } = fixture(fixtureSession);
        provider._probeConnectionService.runOpenOcd = async () => ({ exitCode: 0, openocdTail: ["EP_XRDAP_AP=0"] });
        const controller = provider._sampling;
        controller.consumerTypes = () => ({
            graphs: new Map([["chart", new Map([["tick", "u32"]])]]),
            sidebar: new Map()
        });
        provider._probeConnectionService.prepare = async () => {
            order.push("prepare");
            return {
                probe: "cmsis-dap.cfg",
                target: "stm32h7x.cfg",
                targetCheck,
                selectionIdentity: { kind: "usb", serial },
                transport: "swd"
            };
        };
        try {
            native.available = true;
            await provider._agentOps.controlSampling("start");
            assert.strictEqual(controller.session.options.targetCheck, targetCheck);
            assert.strictEqual(controller.session.options.adapterSerial, serial);
            assert.strictEqual(controller.session.options.xrdapStartFailed, true);
            assert.deepStrictEqual(order, ["prepare", "xrdap", "stop:xrdap", "openocd"]);
            await provider._agentOps.controlSampling("stop");
        } finally {
            native.available = wasAvailable;
        }
    });

    await scenario("Changing a composite across the XR-DAP read limit keeps the sampling session", async () => {
        const { getXrDapNative } = require("../src/xrdapNative");
        const native = getXrDapNative();
        const wasAvailable = native.available;
        const { provider } = fixture();
        const controller = provider._sampling;
        let size = 256;
        controller.activeReadPlan = () => [{ name: "table", address: 0x20000000, size, isComposite: true }];
        controller.consumerTypes = () => ({ graphs: new Map(), sidebar: new Map([["table", {}]]) });
        provider._probeConnectionService.runOpenOcd = async () => ({ exitCode: 0, openocdTail: ["EP_XRDAP_AP=0"] });
        provider._probeConnectionService.prepare = async () => ({
            probe: "cmsis-dap.cfg",
            target: "stm32h7x.cfg",
            selectionIdentity: { kind: "usb", serial: "XRobot-XRDAP-serial" },
            transport: "swd"
        });
        try {
            native.available = true;
            await controller.start(undefined, undefined, "sidebar");
            const originalSession = controller.session;
            assert.strictEqual(originalSession.options.backend, "xrdap");

            size = 257;
            await controller.refreshSamplingPlan();
            assert.strictEqual(originalSession.stopped, false);
            assert.strictEqual(controller.session, originalSession);
            assert.strictEqual(controller.session.items[0].size, 257);

            size = 256;
            await controller.refreshSamplingPlan();
            assert.strictEqual(controller.session.options.backend, "xrdap");
        } finally {
            native.available = wasAvailable;
            await controller.stop();
        }
    });

    const { provider: p, sidebar, chart } = fixture();
    assert.strictEqual((await p._agentOps.controlSampling("status")).running, false);
    assert.strictEqual(sidebar.length, 0, "status queries must not mutate UI state");
    for (const params of [null, [], "bad", { intervalMs: "100" }, { intervalMs: 0 }, { variables: [] }])
        await assert.rejects(p._agentOps.controlSampling("start", params), { code: "INVALID_PARAMS" });
    await assert.rejects(p._agentOps.controlSampling("stop", { intervalMs: 100 }), { code: "INVALID_PARAMS" });
    assert.strictEqual(p._sampling.intent, false);

    const started = await p._agentOps.controlSampling("start", { intervalMs: 250 });
    assert.strictEqual(p.lastInteractive, false, "Agent sampling must not prompt");
    assert.strictEqual(started.running, true);
    assert.strictEqual(started.canRead, true);
    assert.strictEqual(started.intervalMs, 250);
    assert.strictEqual(sidebar.filter((message) => message.type === "liveStatus").at(-1).running, started.running);
    assert.strictEqual(
        sidebar.filter((message) => message.type === "liveStatus").at(-1).frequencyHz,
        20,
        "sidebar target is independent of the waveform target"
    );
    assert.strictEqual(chart.at(-1).frequencyHz, 4);
    const session = p._sampling.session;
    await p._agentOps.controlSampling("start");
    assert.strictEqual(p._sampling.session, session, "repeated start reuses the connection");
    assert.strictEqual(session.intervalMs, 250);
    p._sampling.setArchiveBackpressure(true);
    assert.strictEqual((await p._agentOps.controlSampling("status")).canRead, false);
    p._sampling.setArchiveBackpressure(false);

    // A user stop is reflected in Agent queries; an Agent stop is reflected in both UIs.
    await p._sampling.stop();
    assert.strictEqual((await p._agentOps.controlSampling("status")).running, false);
    await p._sampling.start(undefined, 300, "sidebar");
    assert.strictEqual((await p._agentOps.controlSampling("status")).intervalMs, 300);
    const userSession = p._sampling.session;
    const stopped = await p._agentOps.controlSampling("stop");
    assert.strictEqual(userSession.stopped, true, "stop response waits for connection cleanup");
    assert.strictEqual(stopped.running, false);
    assert.strictEqual(sidebar.filter((message) => message.type === "liveStatus").at(-1).running, false);
    assert.strictEqual(
        sidebar.filter((message) => message.type === "liveStatus").at(-1).intentEnabled,
        chart.at(-1).intentEnabled
    );
    await p._agentOps.controlSampling("stop");

    await scenario("Live Watch stops stale startup after ELF or RTT waits", async () => {
        for (const waitFor of ["elf", "rtt"]) {
            const { provider, config, vscode } = fixture();
            provider._samplingConfiguration = new SamplingConfiguration({ host: provider, vscode });
            let resume;
            const pending = new Promise((resolve) => (resume = resolve));
            if (waitFor === "elf") provider._elfService = { workerPath: "fixture", ready: () => pending };
            else Object.defineProperty(provider, "_rtt", { value: { yieldForRestart: () => pending } });
            provider._resolveOpenOcdPath = () => assert.fail("Stale backend must not resolve OpenOCD");
            const startup = provider._sampling.start(undefined, 100, "sidebar");
            config.set("backend", "probe-rs");
            resume();
            await assert.rejects(startup, { code: "PROBE_CONFIGURATION_CHANGED" });
            assert.equal(provider._sampling.session, null);
            assert.equal(provider._sampling.intent, false);
            assert.equal(provider._probeCoordinator.anyActive(), false);
        }
    });

    await scenario("Agent sampling settings use the Live Watch services and respect the clock lock", async () => {
        const { provider, chart, config, storage } = fixture();
        const routes = createAgentRoutes(provider);
        const settings = await routes["sampling.configure"]({
            frequencyHz: 37.3,
            unlimited: true,
            pointerExpandedOnly: false,
            clock: { adaptive: false, speedKhz: 5000 }
        });
        assert.strictEqual(settings.frequencyHz, 37.3);
        assert.strictEqual(settings.unlimited, true);
        assert.strictEqual(settings.pointerExpandedOnly, false);
        assert.strictEqual(settings.clock.samplingAdapterSpeedKhz, 5000);
        assert.strictEqual(config.size, 0);
        assert.strictEqual(storage.get("mcu.preference.sampleFrequencyHz"), 37.3);
        assert.strictEqual(storage.get("mcu.preference.samplingAdapterSpeedKhz"), 5000);
        assert.ok(chart.some((message) => message.type === "liveUnlimited" && message.enabled));
        assert.ok(chart.some((message) => message.type === "pointerSampling" && !message.expandedOnly));
        assert.deepStrictEqual((await routes["sampling.status"]()).settings, settings);
        for (const invalid of [{}, { unlimited: "true" }, { clock: { adaptive: true, speedKhz: 5000 } }])
            await assert.rejects(routes["sampling.configure"](invalid), { code: "INVALID_PARAMS" });
        await assert.rejects(routes["sampling.configure"]({ frequencyHz: 12.34 }), {
            code: "INVALID_SAMPLE_FREQUENCY"
        });
        await routes["sampling.start"]();
        await assert.rejects(routes["sampling.configure"]({ unlimited: false, clock: { adaptive: true } }), {
            code: "PROBE_CONFIGURATION_BUSY"
        });
        assert.strictEqual(provider._sampling.unlimitedEnabled(), true);
        await routes["sampling.stop"]();
        const restored = await routes["sampling.configure"]({ unlimited: false, clock: { adaptive: true } });
        assert.strictEqual(restored.unlimited, false);
        assert.strictEqual(restored.clock.adaptive, true);
        assert.strictEqual(restored.clock.samplingAdapterSpeedKhz, 0);
    });

    await scenario("Persistent sampling validates fast intervals against the selected backend", async () => {
        const { provider } = fixture();
        const routes = createAgentRoutes(provider);
        await assert.rejects(routes["sampling.start"]({ intervalMs: 0.009 }), { code: "INVALID_PARAMS" });
        try {
            const status = await routes["sampling.start"]({ intervalMs: 0.01 });
            assert.strictEqual(status.intervalMs, 0.01);
            assert.strictEqual(provider._sampling.session.options.intervalMs, 0.01);
        } finally {
            await routes["sampling.stop"]();
        }
        provider._sampling._samplingLimits = () => ({ minIntervalMs: 5, maxIntervalMs: 10000 });
        await assert.rejects(routes["sampling.start"]({ intervalMs: 0.01 }), { code: "INVALID_PARAMS" });
        await assert.rejects(routes["sampling.start"]({ intervalMs: 5.5 }), { code: "INVALID_PARAMS" });
    });

    await scenario("Agent sampling frequency follows the active backend limit", async () => {
        const { provider, config } = fixture();
        const routes = createAgentRoutes(provider);
        await routes["sampling.start"]();
        try {
            const openocdSettings = await routes["sampling.configure"]({ frequencyHz: 1000 });
            assert.strictEqual(openocdSettings.frequencyHz, 1000);
            assert.strictEqual(provider._sampling.session.intervalMs, 1);
            assert.strictEqual(config.has("sampleFrequencyHz"), false);

            provider._sampling.session.options.backend = "xrdap";
            const xrdapSettings = await routes["sampling.configure"]({ frequencyHz: 2500 });
            assert.strictEqual(xrdapSettings.frequencyHz, 2500);
            assert.strictEqual(provider._sampling.session.intervalMs, 0.4);
            assert.strictEqual(config.has("sampleFrequencyHz"), false);

            const router = provider._sampling._router();
            const originalLimits = router.samplingLimits;
            router.samplingLimits = () => ({
                minFrequencyHz: 0.1,
                maxFrequencyHz: 200,
                minIntervalMs: 5,
                maxIntervalMs: 10000,
                minClockKhz: 1000,
                maxClockKhz: 20000,
                clockStepKhz: 1000,
                supportsAdaptiveClock: true,
                supportsUnlimited: true
            });
            try {
                await assert.rejects(routes["sampling.configure"]({ frequencyHz: 1000 }), {
                    code: "INVALID_SAMPLE_FREQUENCY"
                });
            } finally {
                router.samplingLimits = originalLimits;
            }
        } finally {
            await routes["sampling.stop"]();
        }
    });

    await scenario("Disconnected sampling keeps its diagnostic after cleanup", async () => {
        const { provider } = fixture();
        await provider._agentOps.controlSampling("start");
        const failed = provider._sampling.session;
        failed.handlers.onDisconnect(
            Object.assign(new Error("response timed out"), {
                code: "OPENOCD_RPC_TIMEOUT",
                details: { operation: "memory-scatter", timeoutMs: 2000 }
            })
        );
        await new Promise((resolve) => setImmediate(resolve));
        const status = await provider._agentOps.controlSampling("status");
        assert.strictEqual(status.running, false);
        assert.strictEqual(status.lastDisconnect.code, "OPENOCD_RPC_TIMEOUT");
        assert.strictEqual(status.lastDisconnect.details.operation, "memory-scatter");
        await provider._agentOps.controlSampling("stop");
        assert.strictEqual(provider._sampling.status().lastDisconnect.details.timeoutMs, 2000);
    });

    await scenario("An overrun does not arm a zero-delay timer", async () => {
        const { provider } = fixture();
        const clock = new FakeClock();
        provider._agentOps.clock = { ...clock, monotonicMs: clock.now };
        await provider._agentOps._waitInterval(0);
        assert.strictEqual(clock.tasks.size, 0);
    });

    await scenario("A failed sample records completed progress without replaying reads", async () => {
        const { provider } = fixture();
        let reads = 0;
        provider.readElfSymbols = () => ({
            elf: {},
            symbols: [{ name: "tick", address: 0x20000000, size: 4, watchType: "u32" }]
        });
        provider._elfView.prepareLayouts = async () => {};
        provider._sampling.runtimeReadRanges = () => [];
        provider._writes.firmwareConsistency = () => ({});
        provider._agentOps._waitInterval = async () => {};
        provider._agentOps.withProbe = (handler) =>
            handler({
                source: "temporary-probe",
                temporary: false,
                session: {
                    readOnce: async () => {
                        if (++reads === 3)
                            throw Object.assign(new Error("timeout"), {
                                code: "OPENOCD_RPC_TIMEOUT",
                                details: { timeoutMs: 2000 }
                            });
                        return [{ name: "tick", bytes: [reads, 0, 0, 0], t: reads * 100 }];
                    }
                }
            });
        await assert.rejects(
            provider._agentOps.sampleVariables({ variables: ["tick"], count: 10, intervalMs: 5 }),
            (error) => {
                assert.strictEqual(error.details.completedSamples, 2);
                assert.strictEqual(error.details.lastSampleTimestamp, 200);
                assert.strictEqual(error.details.requestedSamples, 10);
                assert.strictEqual(error.details.timeoutMs, 2000);
                return true;
            }
        );
        assert.strictEqual(reads, 3);
        assert.strictEqual(provider._agentOps._sampleRuns.size, 0);
    });

    const busy = p._probeCoordinator.acquire("download");
    await assert.rejects(p._agentOps.controlSampling("start"), { i18nKey: "live.downloadRunning" });
    assert.strictEqual(p._sampling.intent, false);
    busy.release();
    p._resolveOpenOcdPath = async () => null;
    await assert.rejects(p._agentOps.controlSampling("start"), { i18nKey: "live.notReady" });
    assert.strictEqual(sidebar.filter((message) => message.type === "liveStatus").at(-1).error, true);
    assert.strictEqual(p._sampling.starting, false);
    await p._agentOps.controlSampling("stop");

    // Stop during async startup must prevent the late continuation from reopening sampling.
    let resolveExecutable;
    p._resolveOpenOcdPath = () => new Promise((resolve) => (resolveExecutable = resolve));
    const pending = p._agentOps.controlSampling("start");
    assert.strictEqual((await p._agentOps.controlSampling("status")).starting, true);
    const cancelling = p._agentOps.controlSampling("stop");
    assert.strictEqual(p._sampling.starting, true, "startup keeps its reservation until cancellation settles");
    resolveExecutable("fake-openocd");
    await cancelling;
    assert.strictEqual((await pending).running, false);
    assert.strictEqual(p._sampling.running, false);

    const { provider: q } = fixture();
    q._sampling.activeReadPlan = () => [];
    const empty = await q._agentOps.controlSampling("start");
    assert.strictEqual(empty.intentEnabled, true);
    assert.strictEqual(empty.canRead, false, "empty watch lists do not claim acquisition");
    await q._agentOps.controlSampling("stop");
    q._agentOps._readLease = q._probeCoordinator.acquire("agentRead");
    const temporary = (q._agentOps.readSession = new Session());
    q._agentOps._postSampling(true, "live.agentSampling");
    await q._agentOps.controlSampling("stop");
    assert.strictEqual(temporary.stopped, true);
    assert.strictEqual(q._agentOps.readRunning, false);
    assert.strictEqual(q._agentOps._samplingStatus, null);

    // Shared debugging stays alive while Agent disables acquisition and clears restart intent.
    q._debugBridge.hasSession = true;
    q.debugLaunch.managedServer = {
        samplingEnabled: true,
        setSamplingEnabled(value) {
            this.samplingEnabled = value;
            return value;
        }
    };
    await q._agentOps.controlSampling("start");
    await q._agentOps.controlSampling("stop");
    assert.strictEqual(q._debugBridge.hasSession, true);
    assert.strictEqual(q._debugBridge.intentEnabled, false);
    assert.strictEqual(q.debugLaunch.managedServer.samplingEnabled, false);
    assert.strictEqual((await q._agentOps.controlSampling("status")).running, false);

    await scenario("Cancel Agent reads during connection preparation and port resolution", async () => {
        const { DebugLifecycle } = require("../src/services/debugLifecycle");
        const tick = () => new Promise((resolve) => setImmediate(resolve));
        function deferred() {
            let resolve;
            const promise = new Promise((done) => {
                resolve = done;
            });
            return { promise, resolve };
        }
        function providerFixture() {
            const sessions = [],
                statuses = [];
            class Session {
                constructor(_options, events) {
                    this.events = events;
                    sessions.push(this);
                }
                setWatch() {}
                setSamplingEnabled(value) {
                    this.enabled = value;
                }
                async start() {
                    this.started = true;
                }
                async stop() {
                    return true;
                }
            }
            const P = loadProvider(
                { debug: {}, workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) } },
                { "./liveWatch": { ManagedOpenOcdSession: Session } }
            );
            const p = Object.create(P.prototype);
            Object.assign(p, {
                _probeCoordinator: new ProbeCoordinator(),
                _samplingCoordinator: new SamplingCoordinator(),
                _probeConnectionService: { prepare: async () => ({}) },
                _debugBridge: { setIntent() {}, agentStatus: () => ({ state: "inactive" }) },
                _context: { workspaceState: { get: () => "configured" } },
                _commandContext: () => ({}),
                _t: (key) => key,
                _resolveTclPort: async () => 1234,
                _resolveOpenOcdPath: async () => "fake",
                _postConsumerStatuses: (status) => statuses.push(status),
                _postLive() {}
            });
            Object.assign(p._agentOps, { _postSampling() {} });
            Object.assign(p.debugLaunch, { lifecycle: new DebugLifecycle() });
            Object.assign(p._sampling, {
                consumers: new Set(),
                setIntervalMs() {},
                handleRawSamples: () => {
                    throw Error("Late sample accepted");
                }
            });
            Object.assign(p._sampling, { activeReadPlan: () => [{ name: "tick", address: 0x20000000, size: 4 }] });
            return { p, sessions, statuses };
        }
        for (const phase of ["prepare", "port"]) {
            const fixture = providerFixture(),
                gate = deferred();
            if (phase === "prepare") fixture.p._probeConnectionService.prepare = () => gate.promise;
            else fixture.p._resolveTclPort = () => gate.promise;
            const read = fixture.p._agentOps.withProbe(async () => {
                throw Error("Cancelled handler ran");
            });
            const rejected = assert.rejects(read, { code: "AGENT_READ_CANCELLED" });
            await tick();
            const cancelled = fixture.p._agentOps.stopReadIfRunning();
            gate.resolve(phase === "prepare" ? {} : 1234);
            await Promise.all([rejected, cancelled]);
            assert.strictEqual(fixture.sessions.length, 0);
            assert.strictEqual(fixture.p._probeCoordinator.anyActive(), false);
        }
    });

    await scenario("Respect backpressure, pause and continue transitions", async () => {
        const { DebugSessionBridge } = require("../src/services/debugSessionBridge");
        const sampling = new SamplingCoordinator();
        const bridge = new DebugSessionBridge();
        try {
            bridge.sessions.set("session", { id: "session" });
            bridge.intentEnabled = true;
            bridge.capabilities.read = true;
            const server = {
                samplingEnabled: true,
                deliveryHold: false,
                setSamplingEnabled(value) {
                    this.samplingEnabled = value;
                    return value;
                },
                setDeliveryHold(held) {
                    this.deliveryHold = held;
                }
            };
            const status = () => sampling.status({ intent: true, bridge, managedServer: server });
            assert.strictEqual(status().mode, "debug-running-sampling");
            sampling.setBackpressure(true);
            sampling.setDebugIntent(bridge, true);
            sampling.setRuntimeEnabled(server, true, bridge);
            assert.strictEqual(bridge.intentEnabled, false, "host-driven DAP sampling still pauses");
            assert.strictEqual(server.samplingEnabled, true, "Worker sampling keeps acquiring under backpressure");
            assert.strictEqual(server.deliveryHold, true, "and holds delivery until the archive drains");
            sampling.setDebugIntent(bridge, true);
            assert.strictEqual(bridge.intentEnabled, false);
            assert.strictEqual(status().canRead, false);
            sampling.setBackpressure(false);
            sampling.setDeliveryHold(server);
            assert.strictEqual(server.deliveryHold, false);
            sampling.setDeliveryHold(null);
            bridge.paused = true;
            assert.strictEqual(sampling.setRuntimeEnabled(server, true, bridge), false);
            bridge.paused = false;
            bridge.transitionKind = "continue";
            assert.strictEqual(sampling.setRuntimeEnabled(server, true, bridge), false);
            bridge.transitionKind = "";
            assert.strictEqual(sampling.setRuntimeEnabled(server, true, bridge), true);
            assert.strictEqual(status().source, "openocd");
            assert.strictEqual(
                sampling.status({ intent: false, bridge: { hasSession: false }, standaloneRunning: false }).mode,
                "stopped"
            );
        } finally {
            bridge.dispose();
        }
    });

    await scenario("Keep concurrent sample interval waits independent", async () => {
        const Provider = loadProvider({ debug: {}, workspace: {} });
        const host = Object.create(Provider.prototype);
        const timeout = (ms) => new Promise((resolve) => setTimeout(() => resolve("hung"), ms).unref());
        // Two variables.sample calls sharing a live connection: the shorter wait used to clear the longer one's
        // timer and drop its resolver, leaving the second call pending forever.
        const long = host._agentOps._waitInterval(40).then(() => "done");
        const short = host._agentOps._waitInterval(5).then(() => "done");
        assert.strictEqual(await short, "done");
        assert.strictEqual(await Promise.race([long, timeout(1000)]), "done");

        // Cancelling the temporary-probe read wakes only its own waits.
        const started = Date.now();
        const temporaryRun = { temporary: true, cancelled: false, wake: null };
        const sharedRun = { temporary: false, cancelled: false, wake: null };
        host._agentOps._sampleRuns = new Set([temporaryRun, sharedRun]);
        const temporary = host._agentOps._waitInterval(60000, temporaryRun).then(() => "woken");
        const shared = host._agentOps._waitInterval(30, sharedRun).then(() => Date.now() - started);
        host._agentOps._wakeReadDelays();
        assert.strictEqual(await Promise.race([temporary, timeout(1000)]), "woken");
        assert.ok((await shared) >= 25, "a shared-connection wait keeps its interval");
        assert.strictEqual(sharedRun.cancelled, false);
        assert.strictEqual(temporaryRun.wake, null, "settled waits are not retained");
    });

    await scenario("Count read time inside the variables.sample interval", async () => {
        const Provider = loadProvider({ debug: {}, workspace: {} });
        const host = Object.create(Provider.prototype);
        const waits = [];
        const clock = new FakeClock();
        host._agentOps.clock = { ...clock, monotonicMs: clock.now };
        let readMs = 0;
        {
            Object.assign(host, {
                readElfSymbols: () => ({
                    elf: {},
                    symbols: [{ name: "tick", address: 0x20000000, size: 4, watchType: "u32" }]
                })
            });
            Object.assign(host._agentOps, {
                withProbe: (handler) =>
                    handler({
                        session: {
                            readOnce: async () => {
                                clock.time += readMs;
                                readMs = readMs ? 80 : 13;
                                return [];
                            }
                        },
                        source: "live-sampling",
                        temporary: false
                    }),
                _waitInterval: async (ms) => {
                    waits.push(ms);
                    clock.time += ms;
                }
            });
            Object.assign(host._writes, { firmwareConsistency: () => ({}) });
            Object.assign(host._elfView, { prepareLayouts: async () => {} });
            Object.assign(host._sampling, { runtimeReadRanges: () => [] });
            await host._agentOps.sampleVariables({ variables: [{ name: "tick" }], count: 4, intervalMs: 50 });
            assert.deepStrictEqual(waits, [50, 37, 0], "a read longer than the interval does not wait");
        }
    });

    await scenario(
        "Abort during a borrowed read without scheduling another wait or finishing successfully",
        async () => {
            const Provider = loadProvider({ debug: {}, workspace: {} });
            const host = Object.create(Provider.prototype);
            host.readElfSymbols = () => ({
                elf: {},
                symbols: [{ name: "tick", address: 0x20000000, size: 4, watchType: "u32" }]
            });
            host._elfView.prepareLayouts = async () => {};
            host._sampling.runtimeReadRanges = () => [];
            const ops = host._agentOps;
            ops.clock = new FakeClock();
            ops.stopReadIfRunning = () => assert.fail("cannot stop a borrowed probe");
            for (const abortAt of [1, 2]) {
                let cancel,
                    reads = 0;
                ops.withProbe = (handler) =>
                    handler({
                        temporary: false,
                        session: {
                            readOnce: async () => {
                                if (++reads === abortAt) cancel();
                                return [];
                            }
                        }
                    });
                const result = assert.rejects(
                    ops.sampleVariables({ variables: ["tick"], count: 2, intervalMs: 60000 }, true, {
                        onAbort(fn) {
                            cancel = fn;
                        }
                    }),
                    { code: "AGENT_READ_CANCELLED" }
                );
                await ops.clock.advance((abortAt - 1) * 60000);
                assert.equal(ops.clock.tasks.size, 0);
                assert.equal(ops._sampleRuns.size, 0);
                await result;
            }
        }
    );
    await scenario("Stop a variables.sample running on a borrowed connection", async () => {
        const Provider = loadProvider({ debug: {}, workspace: {} });
        const host = Object.create(Provider.prototype);
        let reads = 0;
        const stops = [];
        Object.assign(host, {
            readElfSymbols: () => ({
                elf: {},
                symbols: [{ name: "tick", address: 0x20000000, size: 4, watchType: "u32" }]
            })
            // A live-sampling (or debug server) connection is reused, not a temporary probe session.
        });
        Object.assign(host._agentOps, {
            withProbe: (handler) =>
                handler({
                    session: { readOnce: async () => (reads++, []) },
                    source: "live-sampling",
                    temporary: false
                }),
            stopReadIfRunning: () => (stops.push("agent"), null)
        });
        Object.assign(host._writes, { firmwareConsistency: () => ({}) });
        Object.assign(host._elfView, { prepareLayouts: async () => {} });
        Object.assign(host._sampling, {
            stop: async () => stops.push("live"),
            status: () => ({ running: false }),
            intervalMs: 100
        });
        Object.assign(host._sampling, { runtimeReadRanges: () => [] });
        const sampling = host._agentOps.sampleVariables({
            variables: [{ name: "tick" }],
            count: 1000,
            intervalMs: 60000
        });
        const outcome = sampling.then(
            () => "completed",
            (error) => error.code
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.strictEqual(reads, 1, "the first sample is read before the interval wait");
        await host._agentOps.controlSampling("stop");
        assert.strictEqual(
            await Promise.race([outcome, new Promise((r) => setTimeout(() => r("hung"), 1000).unref())]),
            "AGENT_READ_CANCELLED"
        );
        assert.strictEqual(reads, 1, "no sample is read after the stop");
        assert.deepStrictEqual(stops, ["agent", "live"]);
        assert.strictEqual(host._agentOps._sampleRuns.size, 0);
    });

    await scenario("Agent records the saved chart without a panel and reopens through the archive", async () => {
        const { provider: host } = fixture();
        const item = { name: "tick", address: 0x20000000, size: 4, type: "u32" };
        const scope = CACHE_KEYS.watchList;
        const history = new ChartHistoryService({
            workerPath: path.resolve(__dirname, "../src/chartHistoryWorker.js"),
            maxBytes: 512 * 1024 * 1024
        });
        const archive = new SamplingArchive({ rootDir: await fs.mkdtemp(path.join(os.tmpdir(), "agent-chart-")) });
        Object.assign(host, {
            _chartHistory: history,
            _liveWatchService: new LiveWatchService(elfSymbols),
            _samplingArchive: archive,
            _scalarWatchList: (key) => (key === scope ? [item] : []),
            readElfSymbols: () => ({ symbols: [item] }),
            _latestSidebarSamples: new Map()
        });
        host._context.workspaceState.get = (key) => (key === CACHE_KEYS.sidebarWriteList ? [] : "configured");
        host._livePanels.clear();
        const sampling = host._sampling;
        delete sampling.activeReadPlan;
        sampling._postSidebarBatch = () => {};

        try {
            const started = await host._agentOps.controlSampling("start");
            assert.strictEqual(started.running, true);
            assert.deepStrictEqual(
                sampling.session.items.map(({ name }) => name),
                ["tick"]
            );
            const first = Date.now() + 1;
            const send = (t, value) => {
                const bytes = Buffer.alloc(4);
                bytes.writeUInt32LE(value);
                sampling.session.handlers.onSampleFrames([{ t, samples: [{ name: item.name, bytes }] }], {
                    graphNames: [item.name],
                    sidebarNames: []
                });
            };
            send(first, 7);
            sampling.session.options.backend = "xrdap";
            sampling.session.capabilities = { drainOnStop: true };
            sampling.session.stop = async () => {
                assert.strictEqual(sampling.intent, false);
                send(first + 20, 9);
                return true;
            };
            await host._agentOps.controlSampling("stop");
            assert.strictEqual(archive.status(scope).rows, 2);
            sampling.lastDisconnect = { code: "PROBE_COMMUNICATION_FAILED", message: "lost" };
            assert.strictEqual(sampling.status().lastDisconnect.code, "PROBE_COMMUNICATION_FAILED");
            await host._agentOps.controlSampling("start");
            assert.strictEqual(sampling.status().lastDisconnect, undefined, "new sampling start clears lastDisconnect");
            const interrupted = sampling.session;
            interrupted.options.backend = "xrdap";
            interrupted.capabilities = { drainOnStop: true };
            interrupted.stop = async ({ discardPending = false } = {}) => {
                assert.strictEqual(discardPending, false);
                send(first + 40, 11);
                return true;
            };
            interrupted.connectionFailed = true;
            interrupted.handlers.onDisconnect(
                Object.assign(new Error("Probe stopped"), { code: "XRDAP_SAMPLING_STOPPED" })
            );
            await sampling.stopPromise;
            assert.strictEqual(archive.status(scope).rows, 3);

            await archive.flush();
            await history.request("archiveProgress", [{ dataPath: archive.dataPath, bytes: archive.indexedBytes }]);
            for (let reopen = 0; reopen < 2; reopen++) {
                const entry = { watchKey: scope, ready: true, latestSamples: new Map(), post() {} };
                host._livePanels.set(1, entry);
                host._syncGraphTarget(entry, true);
                const result = await history.request("viewport", [
                    scope,
                    ["tick"],
                    { min: first, max: first + 40 },
                    100
                ]);
                assert.deepStrictEqual(
                    decodeViewport(result.series).flatMap(({ arr }) => arr.map(({ v }) => v)),
                    [7, 9, 11]
                );
                await history.request("remove", [scope]);
                host._livePanels.delete(1);
            }
        } finally {
            await sampling.stop();
            await history.dispose();
            await archive.dispose();
        }
    });

    console.log("Agent sampling control and shared UI state tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
