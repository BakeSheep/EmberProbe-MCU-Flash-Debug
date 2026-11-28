"use strict";
const assert = require("assert");
const { loadProvider, createProvider } = require("./helpers/load-provider");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { DebugLifecycle, DEBUG_STARTUP_TIMEOUT_MS } = require("../src/services/debugLifecycle");
const { DebugSessionBridge } = require("../src/services/debugSessionBridge");
const { SamplingCoordinator } = require("../src/services/samplingCoordinator");
const { ProbeCoordinator } = require("../src/probeCoordinator");
(async () => {
    const coordinator = new SamplingCoordinator();
    const access = (status) => [status.canWrite, status.haltWrite];
    const bridge = {
        hasAnySession: false,
        hasSession: false,
        paused: false,
        conflict: false,
        transitionKind: "",
        status() {
            return {
                mode: this.paused
                    ? "debug-paused-ready"
                    : this.conflict
                      ? "debug-session-conflict"
                      : "debug-running-waiting",
                canWrite: this.paused && !this.conflict,
                source: "dap"
            };
        }
    };
    assert.deepStrictEqual(access(coordinator.status({ intent: true, bridge, standaloneRunning: true })), [true, true]);
    for (const [intent, standaloneRunning] of [
        [false, true],
        [true, false],
        [false, false]
    ])
        assert.deepStrictEqual(access(coordinator.status({ intent, bridge, standaloneRunning })), [false, false]);
    bridge.hasAnySession = bridge.hasSession = true;
    bridge.paused = true;
    assert.deepStrictEqual(access(coordinator.status({ intent: true, bridge })), [true, true]);
    bridge.paused = false;
    const server = { samplingEnabled: true, ready: true, writeAndVerify() {} };
    const runtimeStatus = () => coordinator.status({ intent: true, bridge, managedServer: server });
    assert.strictEqual(runtimeStatus().mode, "debug-running-sampling");
    assert.deepStrictEqual(access(runtimeStatus()), [true, false]);
    for (const [property, value] of [
        ["ready", false],
        ["stopped", true],
        ["pollingFailed", true],
        ["samplingEnabled", false],
        ["writeAndVerify", undefined]
    ]) {
        const previous = server[property];
        server[property] = value;
        assert.deepStrictEqual(access(runtimeStatus()), [false, false], property);
        server[property] = previous;
    }
    server.capabilities = { runtimeRead: false };
    assert.deepStrictEqual(access(runtimeStatus()), [false, false]);
    delete server.capabilities;
    for (const [property, value] of [
        ["conflict", true],
        ["transitionKind", "continue"]
    ]) {
        const previous = bridge[property];
        bridge[property] = value;
        assert.deepStrictEqual(access(runtimeStatus()), [false, false], property);
        bridge[property] = previous;
    }
    assert.deepStrictEqual(access(coordinator.status({ intent: false, bridge, managedServer: server })), [
        false,
        false
    ]);
    coordinator.setBackpressure(true);
    assert.deepStrictEqual(access(runtimeStatus()), [false, false]);
    assert.deepStrictEqual(access(coordinator.status({ intent: true, bridge, agentStatus: { canWrite: true } })), [
        false,
        false
    ]);
    coordinator.setBackpressure(false);
    assert.deepStrictEqual(
        access(coordinator.status({ intent: true, bridge, agentStatus: { canWrite: false, haltWrite: true } })),
        [false, false]
    );

    const StatusProvider = loadProvider();
    const provider = Object.create(StatusProvider.prototype);
    const messages = [];
    Object.assign(provider, {
        _samplingCoordinator: coordinator,
        _debugBridge: bridge,
        _livePanels: new Map([["chart", { post: (message) => messages.push(message) }]]),
        _webviewView: { webview: { postMessage: (message) => messages.push(message) } }
    });
    Object.assign(provider.debugLaunch, { managedServer: server });
    Object.assign(provider._sampling, { intent: true, unlimitedEnabled: () => false });
    provider._postConsumerStatuses({ mode: "debug-running-sampling", canWrite: true });
    assert(
        messages.every((message) => message.type === "liveStatus" && message.canWrite && message.haltWrite === false)
    );
    provider._postConsumerStatuses({ mode: "debug-running-degraded", canWrite: false });
    assert.deepStrictEqual(access(messages.at(-1)), [false, false]);
    provider._postLive({ type: "liveStatus", running: true });
    assert.deepStrictEqual(access(messages.at(-1)), [true, false]);
    coordinator.setBackpressure(true);
    provider._postConsumerStatuses({ mode: "debug-running-sampling", canWrite: true, haltWrite: true });
    assert.deepStrictEqual(access(messages.at(-1)), [false, false]);
    coordinator.setBackpressure(false);
    provider._sampling.closing = true;
    assert.deepStrictEqual(access(provider._sampling.status()), [false, false]);
    provider._sampling.closing = false;
    server.options = { settingsIdentity: {} };
    provider._probeConnectionService = {
        assertCurrent() {
            throw Error("Connection settings changed");
        }
    };
    assert.deepStrictEqual(access(provider._sampling.status()), [false, false]);
    delete server.options;

    await scenario("Managed TCP startup leaves time for all download commands and startup overhead", async () => {
        const clock = new FakeClock();
        const launch = Object.create(StatusProvider.prototype).debugLaunch;
        launch.lifecycle = new DebugLifecycle({ schedule: clock.schedule, cancel: clock.cancel });
        let recovered = 0;
        launch.recoverStartupTimeout = async () => recovered++;
        const tcpLaunch = { request: "launch", __emberprobeBackendKind: "tcp" };
        for (const [config, expected] of [
            [undefined, 60000],
            [{ ...tcpLaunch, request: "attach" }, 60000],
            [{ ...tcpLaunch, loadFiles: [] }, 60000],
            [tcpLaunch, 180000],
            [{ ...tcpLaunch, loadFiles: [{ file: "first.elf" }, { file: "second.elf" }] }, 300000],
            [{ ...tcpLaunch, __emberprobeDownloadSpeedKhz: 4000 }, 420000]
        ]) {
            const gate = launch.armStartupWatchdog(config);
            assert.strictEqual(launch.lifecycle.timeoutMs, expected);
            let settled = false;
            void gate.then(() => (settled = true));
            await clock.advance(expected - 1);
            assert.strictEqual(settled, false);
            await clock.advance(1);
            assert.strictEqual((await gate).kind, "timeout");
            launch.lifecycle.clear();
        }
        assert.strictEqual(recovered, 6);
    });

    // Scoped so these debug fixtures do not clash with the sampling fixtures above.
    {
        const timers = [];
        const cancelled = [];
        const lifecycle = new DebugLifecycle({
            schedule: (fn) => {
                timers.push(fn);
                return timers.length;
            },
            cancel: (id) => cancelled.push(id)
        });
        assert.strictEqual(DEBUG_STARTUP_TIMEOUT_MS, 60000);
        let recovered = 0;
        const expired = lifecycle.arm(10, () => {
            recovered++;
            lifecycle.clear();
        });
        timers[0]();
        assert.strictEqual((await expired).kind, "timeout");
        await Promise.resolve();
        assert.strictEqual(recovered, 1);
        const ready = lifecycle.arm(10, () => recovered++);
        lifecycle.session = { id: "current" };
        lifecycle.ready({ id: "old" }, true);
        assert.strictEqual(lifecycle.pending, true);
        lifecycle.ready({ id: "current" }, true);
        assert.strictEqual((await ready).kind, "ready");
        timers[1]();
        assert.strictEqual(recovered, 1);
        const early = lifecycle.arm(10, () => recovered++);
        lifecycle.clear({ kind: "terminated" });
        assert.strictEqual((await early).kind, "terminated");

        // DAP convergence tests on DebugLifecycle:
        // 1. Initialized arrives before launch response (success)
        const d1 = lifecycle.arm(10);
        lifecycle.session = { id: "d1" };
        lifecycle.markInitialized({ id: "d1" }, true);
        assert.strictEqual(lifecycle.pending, true);
        lifecycle.markLaunchResponse({ id: "d1" }, true, true);
        assert.strictEqual((await d1).kind, "ready");
        assert.strictEqual(lifecycle.pending, false);

        // 2. Launch response (success) arrives before initialized
        const d2 = lifecycle.arm(10);
        lifecycle.session = { id: "d2" };
        lifecycle.markLaunchResponse({ id: "d2" }, true, true);
        assert.strictEqual(lifecycle.pending, true);
        lifecycle.markInitialized({ id: "d2" }, true);
        assert.strictEqual((await d2).kind, "ready");
        assert.strictEqual(lifecycle.pending, false);

        // 3. Initialized arrives before launch failure
        const d3 = lifecycle.arm(10);
        lifecycle.session = { id: "d3" };
        lifecycle.markInitialized({ id: "d3" }, true);
        assert.strictEqual(lifecycle.pending, true);
        lifecycle.markLaunchResponse({ id: "d3" }, true, false, { message: "Launch failed: target halted" });
        const res3 = await d3;
        assert.strictEqual(res3.kind, "failed");
        assert.strictEqual(res3.message, "Launch failed: target halted");
        assert.strictEqual(lifecycle.pending, false);

        // 4. Launch failure arrives before initialized
        const d4 = lifecycle.arm(10);
        lifecycle.session = { id: "d4" };
        lifecycle.markLaunchResponse({ id: "d4" }, true, false, { message: "Launch failed immediately" });
        const res4 = await d4;
        assert.strictEqual(res4.kind, "failed");
        assert.strictEqual(res4.message, "Launch failed immediately");
        assert.strictEqual(lifecycle.pending, false);

        // 5. Mismatched session events do not trigger ready
        const d5 = lifecycle.arm(10);
        lifecycle.session = { id: "d5" };
        lifecycle.markInitialized({ id: "other" }, false);
        lifecycle.markLaunchResponse({ id: "other" }, false, true);
        assert.strictEqual(lifecycle.pending, true);
        lifecycle.clear({ kind: "terminated" });
        assert.strictEqual((await d5).kind, "terminated");
        const stoppedSessions = [];
        let activeDebugSession = null;
        const P = loadProvider({
            window: { showErrorMessage: () => {} },
            debug: {
                get activeDebugSession() {
                    return activeDebugSession;
                },
                stopDebugging: (s) => {
                    stoppedSessions.push(s);
                    return Promise.resolve(true);
                }
            }
        });
        const p = Object.create(P.prototype);
        p._probeCoordinator = new ProbeCoordinator();
        p._samplingCoordinator = new SamplingCoordinator();
        p._debugBridge = new DebugSessionBridge();
        p.debugLaunch.lifecycle = lifecycle;
        p._sampling.intent = true;
        p._agentOps._samplingStatus = null;
        p.debugLaunch.managedToken = "token";
        p.debugLaunch.managedSessionId = "";
        p.debugLaunch.terminatedSessionIds = new Set();
        p._sampling.activeReadPlan = () => [];
        p._sampling.configureManagedRuntimeWatch = () => [{ name: "tick", address: 0x20000000, size: 4 }];
        p._commandContext = () => ({ folder: { uri: { toString: () => "workspace" } } });
        const server = {
            samplingEnabled: true,
            deliveryHold: false,
            writeAndVerify() {},
            setSamplingEnabled(value) {
                this.samplingEnabled = value;
                return value;
            },
            setDeliveryHold(held) {
                this.deliveryHold = held;
            }
        };
        p.debugLaunch.managedServer = server;
        const session = {
            id: "current",
            type: "emberprobe",
            configuration: { __emberprobeManagedToken: "token" },
            workspaceFolder: { uri: { toString: () => "workspace" } }
        };
        try {
            p.debugLaunch.handleSessionStart(session);
            assert.strictEqual(p.debugLaunch.managedSessionId, "current");
            assert.strictEqual(server.samplingEnabled, false);
            p._samplingCoordinator.setRuntimeEnabled(server, true, p._debugBridge);
            const messages = [];
            const entry = { ready: true, watchKey: "watch", post: (m) => messages.push(m), latestSamples: new Map() };
            p._scalarWatchList = () => [];
            p._syncGraphTarget(entry);
            const liveStatus = messages.find((m) => m.type === "liveStatus");
            assert.strictEqual(liveStatus.mode, "debug-running-sampling");
            assert.deepStrictEqual([liveStatus.canWrite, liveStatus.haltWrite], [true, false]);
            p._livePanels = new Map();
            p._postConsumerStatuses = () => {};
            p._sampling.setArchiveBackpressure(true);
            await p._sampling.refreshSamplingPlan();
            // Runtime sampling runs in the Worker: it keeps acquiring and only holds delivery.
            assert.strictEqual(server.samplingEnabled, true);
            assert.strictEqual(server.deliveryHold, true);
            assert.strictEqual(p._debugBridge.intentEnabled, false);
            let stopped = 0,
                restored = 0;
            p.debugLaunch.stopManagedServer = async () => {
                stopped++;
                p.debugLaunch.managedServer = null;
            };
            p.debugLaunch.restoreSampling = async () => restored++;
            await p.debugLaunch.handleSessionTerminate(session);
            assert.strictEqual(stopped, 1);
            assert.strictEqual(restored, 1);
            await p.debugLaunch.handleSessionTerminate(session);
            p.debugLaunch.handleSessionStart(session);
            assert.strictEqual(p._debugBridge.hasAnySession, false);
            assert.strictEqual(stopped, 1);
        } finally {
            p._debugBridge.dispose();
            lifecycle.clear();
        }
        // Preparing external debug must await pending probe cleanup before returning.
        const q = Object.create(P.prototype),
            events = [];
        q._debugBridge = { setWorkspace: () => {} };
        q._commandContext = () => ({});
        q._probeCoordinator = new ProbeCoordinator();
        q._sampling.session = {};
        q._postConsumerStatuses = () => {};
        q._agentOps.stopReadIfRunning = () => Promise.resolve().then(() => events.push("agent-stopped"));
        q._sampling.stop = () => Promise.resolve().then(() => events.push("live-stopped"));
        await q.debugLaunch.prepareProbe();
        assert.deepStrictEqual(events, ["agent-stopped", "live-stopped"]);

        // Provider integration test: DAP initialized then launch failure triggers idempotent cleanup
        {
            const prov = Object.create(P.prototype);
            const lc = new DebugLifecycle({ schedule: () => 1, cancel: () => {} });
            prov._probeCoordinator = new ProbeCoordinator();
            prov._samplingCoordinator = new SamplingCoordinator();
            prov._debugBridge = new DebugSessionBridge();
            prov.debugLaunch.lifecycle = lc;
            prov.debugLaunch.managedToken = "test-token";
            prov.debugLaunch.terminatedSessionIds = new Set();
            prov.debugLaunch.startupErrorReported = false;
            prov.debugLaunch.startupFailureCleanedUp = false;
            prov._t = (key) => key;
            prov._sampling.activeReadPlan = () => [];
            prov._commandContext = () => ({ folder: null });
            prov.debugLaunch.managedServer = { setSamplingEnabled: () => {} };

            const webviewMessages = [];
            prov._webviewView = { webview: { postMessage: (msg) => webviewMessages.push(msg) } };

            let stoppedServerCount = 0;
            let restoredSamplingCount = 0;
            prov.debugLaunch.stopManagedServer = async () => {
                stoppedServerCount++;
            };
            prov.debugLaunch.restoreSampling = async () => {
                restoredSamplingCount++;
            };

            const sess = {
                id: "sess-fail",
                type: "emberprobe",
                configuration: { __emberprobeManagedToken: "test-token" }
            };

            const gate = prov.debugLaunch.armStartupWatchdog();
            prov.debugLaunch.handleSessionStart(sess);
            assert.strictEqual(prov.debugLaunch.managedSessionId, sess.id);
            stoppedSessions.length = 0;

            // Step 1: Initialized event arrives
            prov.debugLaunch.handleAdapterMessage(sess, { type: "event", event: "initialized" });
            assert.strictEqual(prov.debugLaunch.lifecycle.pending, true);
            assert.strictEqual(stoppedServerCount, 0);

            // Step 2: Launch failure response arrives
            prov.debugLaunch.handleAdapterMessage(sess, {
                type: "response",
                command: "launch",
                success: false,
                message: "Target voltage too low"
            });

            // Gate must resolve to failed
            const gateOutcome = await gate;
            assert.strictEqual(gateOutcome.kind, "failed");

            // Verify error reported to webview
            const errors = webviewMessages.filter(
                (message) => message.type === "notice" && message.notice.level === "error"
            );
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0].notice.message, "Target voltage too low");
            assert.strictEqual(prov.debugLaunch.lifecycle.session, null);

            // The command observes the cleared lifecycle, so cleanup must recover the original session from the bridge.
            await prov.debugLaunch.handleStartupFailure(prov.debugLaunch.lifecycle.session, gateOutcome.message);
            assert.strictEqual(stoppedSessions.length, 1);
            assert.strictEqual(stoppedSessions[0], sess);
            assert.strictEqual(prov._debugBridge.hasAnySession, false);
            assert.strictEqual(stoppedServerCount, 1);
            assert.strictEqual(restoredSamplingCount, 1);

            // Idempotent: repeated calls must NOT repeat cleanup
            await prov.debugLaunch.handleStartupFailure(sess, gateOutcome.message);
            assert.strictEqual(stoppedServerCount, 1);
            assert.strictEqual(restoredSamplingCount, 1);

            prov._debugBridge.dispose();
            lc.clear();
        }

        // Failure before a managed session starts must leave unrelated sessions alone.
        {
            const prov = Object.create(P.prototype);
            const lc = new DebugLifecycle({ schedule: () => 1, cancel: () => {} });
            const coordinator = new ProbeCoordinator();
            prov._probeCoordinator = coordinator;
            prov._debugBridge = new DebugSessionBridge();
            prov.debugLaunch.lifecycle = lc;
            prov.debugLaunch.managedToken = "managed-token";
            prov.debugLaunch.managedSessionId = "";
            prov.debugLaunch.terminatedSessionIds = new Set();
            prov.debugLaunch.startupErrorReported = false;
            prov.debugLaunch.startupFailureCleanedUp = false;
            prov._t = (key) => key;
            const unrelated = {
                id: "other-session",
                type: "emberprobe",
                configuration: { __emberprobeManagedToken: "other-token" }
            };
            prov._debugBridge.attach(unrelated);
            activeDebugSession = unrelated;
            stoppedSessions.length = 0;
            let stoppedServer = false;
            prov.debugLaunch.serverLease = coordinator.acquire("debugServer");
            prov.debugLaunch.managedServer = {
                setSamplingEnabled: () => {},
                stop: async () => {
                    stoppedServer = true;
                }
            };
            prov.debugLaunch.restoreSampling = async () => {};
            const gate = lc.arm(10);

            await prov.debugLaunch.handleStartupFailure(null, "launch failed");
            assert.strictEqual((await gate).kind, "failed");
            assert.strictEqual(stoppedSessions.length, 0);
            assert.strictEqual(prov._debugBridge.allSessions.get(unrelated.id), unrelated);
            assert.strictEqual(prov.debugLaunch.terminatedSessionIds.has(unrelated.id), false);
            assert.strictEqual(stoppedServer, true);
            assert.strictEqual(coordinator.isActive("debugServer"), false);

            activeDebugSession = null;
            prov._debugBridge.dispose();
            lc.clear();
        }

        // Provider integration test: Launch success response then initialized event resolves to ready
        {
            const prov = Object.create(P.prototype);
            const lc = new DebugLifecycle({ schedule: () => 1, cancel: () => {} });
            prov._probeCoordinator = new ProbeCoordinator();
            prov._debugBridge = new DebugSessionBridge();
            prov.debugLaunch.lifecycle = lc;
            prov.debugLaunch.managedToken = "test-token";
            prov.debugLaunch.terminatedSessionIds = new Set();
            prov._t = (key) => key;

            let successRecorded = 0;
            prov._probeConnectionService = {
                recordSuccess: () => {
                    successRecorded++;
                }
            };
            prov.debugLaunch.managedServer = { options: { probe: "jlink.cfg" } };

            const sess = {
                id: "sess-succ",
                type: "emberprobe",
                configuration: { __emberprobeManagedToken: "test-token" }
            };

            const gate = prov.debugLaunch.armStartupWatchdog();
            prov.debugLaunch.lifecycle.session = sess;

            // Launch response arrives first
            prov.debugLaunch.handleAdapterMessage(sess, {
                type: "response",
                command: "launch",
                success: true
            });
            assert.strictEqual(successRecorded, 1);
            assert.strictEqual(prov.debugLaunch.lifecycle.pending, true);

            // Initialized arrives second
            prov.debugLaunch.handleAdapterMessage(sess, { type: "event", event: "initialized" });
            assert.strictEqual(prov.debugLaunch.lifecycle.pending, false);
            const gateOutcome = await gate;
            assert.strictEqual(gateOutcome.kind, "ready");

            prov._debugBridge.dispose();
            lc.clear();
        }

        // Provider integration test: Timeout after session has already been created (P1 & P2 verification)
        {
            const prov = Object.create(P.prototype);
            let scheduledTimeoutFn = null;
            const lc = new DebugLifecycle({
                schedule: (fn) => {
                    scheduledTimeoutFn = fn;
                    return 1;
                },
                cancel: () => {}
            });
            const coordinator = new ProbeCoordinator();
            prov._probeCoordinator = coordinator;
            prov._samplingCoordinator = new SamplingCoordinator();
            prov._debugBridge = new DebugSessionBridge();
            prov.debugLaunch.lifecycle = lc;
            prov.debugLaunch.managedToken = "test-token";
            prov.debugLaunch.terminatedSessionIds = new Set();
            prov.debugLaunch.commandPending = true;
            prov.debugLaunch.startupErrorReported = false;
            prov.debugLaunch.startupFailureCleanedUp = false;
            prov._t = (key) => key;
            prov._postConsumerStatuses = () => {};
            prov._commandContext = () => ({ folder: { uri: { toString: () => "workspace" } } });
            prov._sampling.activeReadPlan = () => [];

            // P2 setup: Acquire debugServer lease
            prov.debugLaunch.serverLease = coordinator.acquire("debugServer");
            assert.strictEqual(coordinator.isActive("debugServer"), true);

            let serverStopped = false;
            let samplingRestored = false;
            let leaseHeldDuringStop = false;
            let pendingHeldDuringStop = false;
            let blockedConcurrentAcquire = false;

            prov.debugLaunch.managedServer = {
                samplingEnabled: true,
                setSamplingEnabled(v) {
                    this.samplingEnabled = v;
                },
                stop: async () => {
                    // P2 assertion: Lease and pending MUST still be active while OpenOCD is stopping!
                    leaseHeldDuringStop = coordinator.isActive("debugServer");
                    pendingHeldDuringStop = prov.debugLaunch.commandPending;
                    try {
                        coordinator.acquire("download");
                    } catch (err) {
                        if (err.code === "PROBE_BUSY") blockedConcurrentAcquire = true;
                    }
                    await new Promise((r) => setTimeout(r, 10));
                    serverStopped = true;
                }
            };
            prov.debugLaunch.restoreSampling = async () => {
                // P1 assertion: Session must already be detached from bridge when restoring sampling!
                assert.strictEqual(
                    prov._debugBridge.hasAnySession,
                    false,
                    "bridge must have no session when restoring sampling"
                );
                samplingRestored = true;
            };

            const sess = {
                id: "sess-created-then-timeout",
                type: "emberprobe",
                configuration: { __emberprobeManagedToken: "test-token" }
            };

            const gate = prov.debugLaunch.armStartupWatchdog();

            // Step 1: Session starts and attaches to bridge
            prov.debugLaunch.handleSessionStart(sess);
            assert.strictEqual(prov._debugBridge.hasAnySession, true, "session must be attached to bridge");
            assert.strictEqual(prov.debugLaunch.managedSessionId, sess.id);
            assert.strictEqual(prov.debugLaunch.lifecycle.pending, true);

            // Step 2: Timeout occurs while waiting for startup gate
            assert.ok(scheduledTimeoutFn, "watchdog timeout must be scheduled");
            stoppedSessions.length = 0;

            // Trigger timeout recovery
            await prov.debugLaunch.recoverStartupTimeout();

            // P1 assertions:
            // 1. VS Code stopDebugging was called with the session
            assert.strictEqual(stoppedSessions.length, 1);
            assert.strictEqual(stoppedSessions[0].id, sess.id);
            // 2. Session was detached from debugBridge
            assert.strictEqual(prov._debugBridge.hasAnySession, false);
            // 3. Sampling was restored
            assert.strictEqual(samplingRestored, true);

            // P2 assertions:
            // 1. OpenOCD server stop completed
            assert.strictEqual(serverStopped, true);
            // 2. Lease and pending were held during server stop
            assert.strictEqual(leaseHeldDuringStop, true, "lease must be held during server stop");
            assert.strictEqual(pendingHeldDuringStop, true, "command pending must be held during server stop");
            assert.strictEqual(blockedConcurrentAcquire, true, "concurrent acquire must be blocked during server stop");
            // 3. Lease was released only AFTER server stop completed
            assert.strictEqual(coordinator.isActive("debugServer"), false);
            // 4. Pending was cleared only AFTER cleanup completed
            assert.strictEqual(prov.debugLaunch.commandPending, false);

            // 5. Subsequent probe operation can now acquire lease without conflict
            const newLease = coordinator.acquire("download");
            assert.strictEqual(coordinator.isActive("download"), true);
            newLease.release();

            // 6. Startup gate must resolve to failed
            const gateOutcome = await gate;
            assert.strictEqual(gateOutcome.kind, "failed");

            prov._debugBridge.dispose();
            lc.clear();
        }

        // Provider integration test: Startup gate timeout with session already created
        {
            const prov = Object.create(P.prototype);
            const lc = new DebugLifecycle({ schedule: () => 1, cancel: () => {} });
            const coordinator = new ProbeCoordinator();
            prov._probeCoordinator = coordinator;
            prov._samplingCoordinator = new SamplingCoordinator();
            prov._debugBridge = new DebugSessionBridge();
            prov.debugLaunch.lifecycle = lc;
            prov.debugLaunch.managedToken = "test-token-2";
            prov.debugLaunch.terminatedSessionIds = new Set();
            prov.debugLaunch.commandPending = true;
            prov.debugLaunch.startupErrorReported = false;
            prov.debugLaunch.startupFailureCleanedUp = false;
            prov._t = (key) => key;
            prov._postConsumerStatuses = () => {};
            prov._commandContext = () => ({ folder: { uri: { toString: () => "workspace" } } });
            prov._sampling.activeReadPlan = () => [];

            prov.debugLaunch.serverLease = coordinator.acquire("debugServer");
            let serverStopped = false;
            prov.debugLaunch.managedServer = {
                samplingEnabled: true,
                setSamplingEnabled(v) {
                    this.samplingEnabled = v;
                },
                stop: async () => {
                    serverStopped = true;
                }
            };
            let samplingRestored = false;
            prov.debugLaunch.restoreSampling = async () => {
                samplingRestored = true;
            };

            const sess = {
                id: "sess-gate-timeout",
                type: "emberprobe",
                configuration: { __emberprobeManagedToken: "test-token-2" }
            };

            const gate = prov.debugLaunch.armStartupWatchdog();
            prov.debugLaunch.handleSessionStart(sess);
            assert.strictEqual(prov._debugBridge.hasAnySession, true);

            // Startup gate clears with timeout outcome
            stoppedSessions.length = 0;
            lc.clear({ kind: "timeout" });
            const gateOutcome = await gate;
            assert.strictEqual(gateOutcome.kind, "timeout");

            // MainViewProvider handles failure with session
            await prov.debugLaunch.handleStartupFailure(sess, "debug start timeout");

            assert.strictEqual(stoppedSessions.length, 1);
            assert.strictEqual(stoppedSessions[0].id, sess.id);
            assert.strictEqual(prov._debugBridge.hasAnySession, false);
            assert.strictEqual(serverStopped, true);
            assert.strictEqual(coordinator.isActive("debugServer"), false);
            assert.strictEqual(prov.debugLaunch.commandPending, false);
            assert.strictEqual(samplingRestored, true);

            // Idempotent: second call (e.g. from _recoverDebugStartupTimeout) is a no-op
            await prov.debugLaunch.recoverStartupTimeout();
            assert.strictEqual(stoppedSessions.length, 1);

            prov._debugBridge.dispose();
            lc.clear();
        }

        // Provider integration test: Session termination during startup clears watchdog and cleans up
        {
            const prov = Object.create(P.prototype);
            const lc = new DebugLifecycle({ schedule: () => 1, cancel: () => {} });
            prov._probeCoordinator = new ProbeCoordinator();
            prov._debugBridge = new DebugSessionBridge();
            prov.debugLaunch.lifecycle = lc;
            prov.debugLaunch.managedToken = "test-token";
            prov.debugLaunch.managedSessionId = "sess-term";
            prov.debugLaunch.terminatedSessionIds = new Set();
            prov._t = (key) => key;

            let termStopped = 0;
            let termRestored = 0;
            prov.debugLaunch.stopManagedServer = async () => {
                termStopped++;
            };
            prov.debugLaunch.restoreSampling = async () => {
                termRestored++;
            };

            const sess = {
                id: "sess-term",
                type: "emberprobe",
                configuration: { __emberprobeManagedToken: "test-token" }
            };

            const gate = prov.debugLaunch.armStartupWatchdog();
            prov.debugLaunch.lifecycle.session = sess;

            assert.strictEqual(prov.debugLaunch.lifecycle.pending, true);
            await prov.debugLaunch.handleSessionTerminate(sess);

            const gateOutcome = await gate;
            assert.strictEqual(gateOutcome.kind, "terminated");
            assert.strictEqual(termStopped, 1);
            assert.strictEqual(termRestored, 1);

            prov._debugBridge.dispose();
            lc.clear();
        }
        await scenario("RTT waits for both initialized and launch convergence before attaching", async () => {
            const { provider, dispose } = createProvider({ vscode: { window: { showErrorMessage: () => {} } } });
            try {
                let rttCalls = 0;
                provider._rttController = { onSessionsChanged: () => rttCalls++, stop: async () => {} };
                provider._probeConnectionService.recordSuccess = async () => {};
                provider.debugLaunch.managedServer = { ready: true, options: {} };
                provider.debugLaunch.managedToken = "tok-1";

                const sess1 = { id: "s1", type: "emberprobe", configuration: { __emberprobeManagedToken: "tok-1" } };
                provider.debugLaunch.lifecycle.session = sess1;
                provider.debugLaunch.armStartupWatchdog();
                provider.debugLaunch.handleAdapterMessage(sess1, {
                    type: "response",
                    command: "launch",
                    success: true
                });
                assert.strictEqual(provider.debugLaunch.lifecycle.pending, true);
                assert.strictEqual(rttCalls, 0);
                provider.debugLaunch.handleAdapterMessage(sess1, { type: "event", event: "initialized" });
                assert.strictEqual(provider.debugLaunch.lifecycle.pending, false);
                assert.strictEqual(rttCalls, 1);

                const sess2 = { id: "s2", type: "emberprobe", configuration: { __emberprobeManagedToken: "tok-1" } };
                provider.debugLaunch.lifecycle.session = sess2;
                provider.debugLaunch.armStartupWatchdog();
                provider.debugLaunch.handleAdapterMessage(sess2, { type: "event", event: "initialized" });
                assert.strictEqual(provider.debugLaunch.lifecycle.pending, true);
                assert.strictEqual(rttCalls, 1);
                provider.debugLaunch.handleAdapterMessage(sess2, {
                    type: "response",
                    command: "launch",
                    success: true
                });
                assert.strictEqual(provider.debugLaunch.lifecycle.pending, false);
                assert.strictEqual(rttCalls, 2);
            } finally {
                await dispose();
            }
        });
        await scenario(
            "Structured debug startup failure preserves probe diagnostics and strips live.probeDisconnected",
            async () => {
                const { provider, dispose } = createProvider({ vscode: { window: { showErrorMessage: () => {} } } });
                try {
                    const posted = [];
                    provider._webviewView = { visible: true, webview: { postMessage: (msg) => posted.push(msg) } };
                    const sess = { id: "s3", type: "emberprobe", configuration: { __emberprobeManagedToken: "tok-3" } };
                    provider.debugLaunch.managedToken = "tok-3";
                    provider.debugLaunch.lifecycle.session = sess;
                    provider.debugLaunch.armStartupWatchdog();
                    provider.debugLaunch.startupErrorReported = false;
                    const err = Object.assign(new Error("OpenOCD comm failed"), {
                        code: "PROBE_COMMUNICATION_FAILED",
                        category: "probe_connection",
                        stage: "openocd_start",
                        likelyCause: "HID command mismatch",
                        suggestedActions: ["Enable cmsisDapQuirk"],
                        details: { openocdTail: ["Error: CMSIS-DAP command mismatch"] },
                        i18nKey: "live.probeDisconnected",
                        i18nParams: { reason: "disconnect" }
                    });
                    provider.debugLaunch.reportStartupFailure(err);
                    const notice = posted.findLast((m) => m.type === "notice")?.notice;
                    assert.strictEqual(notice.error.diagnostic.code, "PROBE_COMMUNICATION_FAILED");
                    assert.deepStrictEqual(notice.error.diagnostic.suggestedActions, ["Enable cmsisDapQuirk"]);
                    assert.deepStrictEqual(notice.error.diagnostic.details.openocdTail, [
                        "Error: CMSIS-DAP command mismatch"
                    ]);
                    assert.strictEqual(notice.error.key, undefined);
                    assert.strictEqual(provider.debugLaunch.lifecycle.pending, false);

                    provider.debugLaunch.startupErrorReported = false;
                    provider.debugLaunch.lifecycle.session = sess;
                    provider.debugLaunch.armStartupWatchdog();
                    provider.debugLaunch.reportStartupFailure("plain text");
                    const textNotice = posted.findLast((m) => m.type === "notice")?.notice;
                    assert.strictEqual(textNotice.message, "plain text");
                } finally {
                    await dispose();
                }
            }
        );
        console.log("Debug lifecycle behavior tests passed");
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
