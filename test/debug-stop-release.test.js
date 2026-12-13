"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { loadProvider } = require("./helpers/load-provider");
const { DebugLifecycle } = require("../src/services/debugLifecycle");
const { DebugSessionBridge } = require("../src/services/debugSessionBridge");
const { DebugControlService } = require("../src/services/debugControlService");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { BridgedOpenOcdWrapper } = require("../src/backends/openocd/bridgedFacets");

const ticks = async (count = 10) => {
    for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
};

// Reproduces the real-board ordering: the adapter exits first, so the session leaves the bridge
// (settling debug.stop's state wait) while managed OpenOCD is still stopping and VS Code still
// reports the session as activeDebugSession until its own terminate event arrives later.
function setup() {
    const vscodeDebug = { activeDebugSession: null, terminating: null };
    const P = loadProvider({
        window: { showErrorMessage: () => {} },
        debug: {
            get activeDebugSession() {
                return vscodeDebug.activeDebugSession;
            }
        }
    });
    const p = Object.create(P.prototype);
    const coordinator = new ProbeCoordinator();
    p._probeCoordinator = coordinator;
    p._debugBridge = new DebugSessionBridge();
    p.debugLaunch.lifecycle = new DebugLifecycle();
    p.debugLaunch.terminatedSessionIds = new Set();
    p.debugLaunch.sessionReleases = new Map();
    p._t = (key) => key;
    let restored = 0;
    p.debugLaunch.restoreSampling = async () => restored++;
    let finishStop;
    const server = {
        stops: 0,
        setSamplingEnabled() {},
        stop() {
            this.stops++;
            return new Promise((resolve, reject) => {
                finishStop = { resolve, reject };
            });
        }
    };
    p.debugLaunch.serverLease = coordinator.acquire("debugStart").transition("debugServer");
    p.debugLaunch.managedServer = server;
    p.debugLaunch.managedToken = "token";
    p.debugLaunch.managedSessionId = "s1";
    const session = { id: "s1", type: "emberprobe", configuration: { __emberprobeManagedToken: "token" } };
    p._debugBridge.attach(session);
    vscodeDebug.activeDebugSession = session;
    // The adapter-exit tracker runs the terminate handler without awaiting it, as extension.js does.
    const stopDebugging = (target) => {
        vscodeDebug.terminating = p.debugLaunch.handleSessionTerminate(target);
        return Promise.resolve(true);
    };
    const service = new DebugControlService({
        vscode: { debug: { stopDebugging } },
        debugBridge: p._debugBridge,
        waitForRelease: (target) => p.debugLaunch.sessionReleased(target)
    });
    return {
        p,
        coordinator,
        server,
        session,
        service,
        vscodeDebug,
        finishStop: () => finishStop,
        restored: () => restored
    };
}

function track(promise) {
    const state = { settled: false };
    promise.then(
        () => (state.settled = true),
        () => (state.settled = true)
    );
    return state;
}

(async () => {
    await scenario("debug.stop waits for managed OpenOCD and its lease to be released", async () => {
        const { p, coordinator, server, session, service, vscodeDebug, finishStop, restored } = setup();
        const stopping = service.control({ action: "stop" });
        const state = track(stopping);
        await ticks();
        assert.strictEqual(p._debugBridge.allSessions.has(session.id), false, "the session left the bridge");
        assert.strictEqual(server.stops, 1);
        assert.strictEqual(coordinator.isActive("debugServer"), true, "OpenOCD is still stopping");
        assert.strictEqual(state.settled, false, "debug.stop must not resolve while the probe lease is held");
        // VS Code has not cleared activeDebugSession yet, but the torn-down session no longer counts as busy.
        assert.strictEqual(vscodeDebug.activeDebugSession, session);
        assert.strictEqual(p.debugLaunch.liveSession(), null);

        finishStop().resolve(true);
        const result = await stopping;
        assert.strictEqual(result.status.state, "none");
        assert.deepStrictEqual(Object.values(coordinator.snapshot()).filter(Boolean), []);
        assert.strictEqual(p.debugLaunch.managedServer, null);
        await vscodeDebug.terminating;
        assert.strictEqual(restored(), 1);
        assert.strictEqual(p.debugLaunch.sessionReleased(session), undefined);

        // The next Agent probe operation (attach.prepare reads a variable) proceeds past the
        // busy checks even though VS Code still reports the stopped session as active.
        p._context = { workspaceState: { get: () => undefined } };
        p._probeConnectionService = { resolveProbe: async () => null };
        await assert.rejects(
            p._agentOps.withProbe(async () => "read"),
            (error) => error.code === "CONFIG_INCOMPLETE"
        );
        assert.strictEqual(coordinator.anyActive(), false, "the Agent read lease was released");

        // VS Code's own terminate event arrives afterwards and must not stop OpenOCD twice.
        await p.debugLaunch.handleSessionTerminate(session);
        assert.strictEqual(server.stops, 1);
        assert.strictEqual(restored(), 1);
    });

    await scenario("confirmed native helper exit restores sampling even if target cleanup failed", async () => {
        const { p, coordinator, service, session, vscodeDebug, finishStop, restored } = setup();
        const notices = [];
        p._noticeService = { notify: (...args) => notices.push(args) };
        const stopping = service.control({ action: "stop" });
        await ticks();
        const error = Object.assign(new Error("Core could not resume"), {
            code: "PROBE_RS_TARGET_CLEANUP_FAILED",
            details: { helperExited: true }
        });
        finishStop().reject(error);
        assert.equal((await stopping).status.state, "none");
        await vscodeDebug.terminating;
        assert.equal(coordinator.anyActive(), false);
        assert.equal(restored(), 1);
        assert.equal(p.debugLaunch.sessionReleased(session), undefined);
        assert.equal(notices[0][2].error, error);
    });

    await scenario("debug.stop reports an unconfirmed OpenOCD exit and keeps the lease", async () => {
        const { p, coordinator, server, service, vscodeDebug, finishStop, restored } = setup();
        const stopping = service.control({ action: "stop" });
        await ticks();
        const terminating = vscodeDebug.terminating;
        finishStop().reject(
            Object.assign(new Error("OpenOCD process exit could not be confirmed"), {
                code: "DEBUG_SERVER_STOP_FAILED"
            })
        );
        await assert.rejects(stopping, (error) => error.code === "DEBUG_SERVER_STOP_FAILED");
        await assert.rejects(terminating, (error) => error.code === "DEBUG_SERVER_STOP_FAILED");
        assert.strictEqual(coordinator.isActive("debugServer"), true, "an unconfirmed exit keeps the probe owned");
        assert.strictEqual(p.debugLaunch.managedServer, server, "the server stays reachable for a retry");
        assert.strictEqual(restored(), 0);
        assert.strictEqual(service.controlInFlight, null);
    });

    await scenario(
        "the next debug start retries an unconfirmed OpenOCD stop instead of reporting the probe busy",
        async () => {
            const { p, coordinator, server, service, vscodeDebug, finishStop } = setup();
            p._connectedProbes.assertDriverIdle = () => {};
            p._agentOps.stopReadIfRunning = () => null;
            const stopping = service.control({ action: "stop" });
            await ticks();
            const terminating = vscodeDebug.terminating;
            server.state = "stop-failed";
            finishStop().reject(Object.assign(new Error("unconfirmed"), { code: "DEBUG_SERVER_STOP_FAILED" }));
            await assert.rejects(stopping);
            await assert.rejects(terminating);

            // A retry that still cannot confirm the exit keeps the probe owned and reports why.
            const failedRetry = p.debugLaunch.prepareProbe({ uri: {} });
            await ticks();
            finishStop().reject(Object.assign(new Error("unconfirmed"), { code: "DEBUG_SERVER_STOP_FAILED" }));
            await assert.rejects(failedRetry, (error) => error.code === "DEBUG_SERVER_STOP_FAILED");
            assert.strictEqual(p.debugLaunch.managedServer, server);
            assert.strictEqual(coordinator.isActive("debugServer"), true);

            const retry = p.debugLaunch.prepareProbe({ uri: {} });
            await ticks();
            assert.strictEqual(server.stops, 3);
            finishStop().resolve(true);
            await retry;
            assert.strictEqual(p.debugLaunch.managedServer, null);
            assert.strictEqual(coordinator.isActive("debugServer"), false, "the retried stop releases the probe lease");
        }
    );

    await scenario("a running managed debug server still blocks another debug start", async () => {
        const { p, server } = setup();
        p._connectedProbes.assertDriverIdle = () => {};
        server.state = "ready";
        await assert.rejects(p.debugLaunch.prepareProbe({ uri: {} }), (error) => error.code === "PROBE_BUSY");
        assert.strictEqual(server.stops, 0);
    });

    await scenario("debug.stop of a session without managed OpenOCD resolves once it is gone", async () => {
        const { p, coordinator, server, service } = setup();
        p.debugLaunch.managedSessionId = "";
        const result = await service.control({ action: "stop" });
        assert.strictEqual(result.status.state, "none");
        assert.strictEqual(server.stops, 0);
        assert.strictEqual(coordinator.isActive("debugServer"), true);
    });

    await scenario("a live foreign debug session still blocks Agent probe access", async () => {
        const { p, vscodeDebug } = setup();
        const foreign = { id: "other", type: "python" };
        vscodeDebug.activeDebugSession = foreign;
        assert.strictEqual(p.debugLaunch.liveSession(), foreign);
        p.debugLaunch.terminatedSessionIds.add("s1");
        assert.strictEqual(p.debugLaunch.liveSession(), foreign);
    });

    await scenario(
        "Step 4 (B4/B5): BridgedOpenOcdWrapper preserves unclosed handles on failure, shares concurrent stops, handles partial cleanup, constructor errors, disconnect races, and cancels late openEndpoint",
        async () => {
            // 1. B4 + partial cleanup + consecutive failure then success + concurrent stop sharing.
            let innerStopAttempts = 0;
            let endpointCloseAttempts = 0;
            let innerOk = false;
            let endpointOk = false;
            let releaseStop;
            const wrapper = new BridgedOpenOcdWrapper(
                { backendId: "mock-wireless" },
                {},
                {
                    openEndpoint: async () => ({
                        host: "127.0.0.1",
                        port: 5511,
                        close: async () => {
                            endpointCloseAttempts++;
                            return endpointOk;
                        }
                    }),
                    createInner: () => ({
                        start: async () => ({ gdbPort: 3333 }),
                        stop: async () => {
                            innerStopAttempts++;
                            if (releaseStop) await new Promise((resolve) => (releaseStop = resolve));
                            return innerOk;
                        }
                    })
                }
            );
            await wrapper.start();
            assert.strictEqual(wrapper.ready, true);
            assert.strictEqual(wrapper.state, "ready");

            // Concurrent stop() shares one in-flight attempt and both reject with PROBE_EXIT_UNCONFIRMED.
            releaseStop = () => {};
            const s1 = wrapper.stop();
            const s2 = wrapper.stop();
            await ticks(2);
            releaseStop();
            releaseStop = null;
            await assert.rejects(s1, { code: "PROBE_EXIT_UNCONFIRMED" });
            await assert.rejects(s2, { code: "PROBE_EXIT_UNCONFIRMED" });
            assert.strictEqual(innerStopAttempts, 1);
            assert.strictEqual(endpointCloseAttempts, 1);
            assert.strictEqual(wrapper.state, "stop-failed");
            assert.strictEqual(wrapper.stopped, false);

            // Second retry while both still fail retries BOTH and still rejects PROBE_EXIT_UNCONFIRMED.
            await assert.rejects(wrapper.stop(), { code: "PROBE_EXIT_UNCONFIRMED" });
            assert.strictEqual(innerStopAttempts, 2);
            assert.strictEqual(endpointCloseAttempts, 2);
            assert.strictEqual(wrapper.state, "stop-failed");

            // Partial cleanup: inner succeeds (attempt 3), endpoint still fails (attempt 3).
            innerOk = true;
            await assert.rejects(wrapper.stop(), { code: "PROBE_EXIT_UNCONFIRMED" });
            assert.strictEqual(innerStopAttempts, 3);
            assert.strictEqual(endpointCloseAttempts, 3);
            assert.strictEqual(wrapper.state, "stop-failed");

            // Final retry: inner is ALREADY closed so ONLY endpoint.close() runs (attempt 4); inner stays at 3!
            endpointOk = true;
            assert.strictEqual(await wrapper.stop(), true);
            await assert.rejects(wrapper.start(), { code: "BRIDGE_SESSION_STOPPED" });
            assert.strictEqual(innerStopAttempts, 3, "already-closed inner must not be stopped again");
            assert.strictEqual(endpointCloseAttempts, 4);
            assert.strictEqual(wrapper.state, "stopped");
            assert.strictEqual(wrapper.stopped, true);

            // 2. B5: Stopping during pending openEndpoint prevents createInner/inner.start and closes the late endpoint.
            let resolveLateOpen;
            let lateClosed = 0;
            let lateInnerCreates = 0;
            let lateInnerStarts = 0;
            const lateWrapper = new BridgedOpenOcdWrapper(
                { backendId: "mock-wireless" },
                {},
                {
                    openEndpoint: () =>
                        new Promise((resolve) => {
                            resolveLateOpen = resolve;
                        }),
                    createInner: () => {
                        lateInnerCreates++;
                        return {
                            start: async () => {
                                lateInnerStarts++;
                            },
                            stop: async () => true
                        };
                    }
                }
            );
            const lateStart = lateWrapper.start();
            const lateStop = lateWrapper.stop();
            resolveLateOpen({
                host: "127.0.0.1",
                port: 5512,
                close: async () => {
                    lateClosed++;
                    return true;
                }
            });
            const [startOutcome, stopOutcome] = await Promise.allSettled([lateStart, lateStop]);
            assert.strictEqual(startOutcome.status, "rejected");
            assert.strictEqual(stopOutcome.status, "fulfilled");
            assert.strictEqual(lateInnerCreates, 0);
            assert.strictEqual(lateInnerStarts, 0);
            assert.strictEqual(lateClosed, 1);
            assert.strictEqual(lateWrapper.ready, false);
            assert.strictEqual(lateWrapper.stopped, true);

            // 3. Constructor failure in createInner closes the already-opened endpoint.
            let ctorEndpointCloses = 0;
            const ctorFailWrapper = new BridgedOpenOcdWrapper(
                { backendId: "mock-wireless" },
                {},
                {
                    openEndpoint: async () => ({
                        host: "127.0.0.1",
                        port: 5513,
                        close: async () => {
                            ctorEndpointCloses++;
                            return true;
                        }
                    }),
                    createInner: () => {
                        throw new Error("inner ctor boom");
                    }
                }
            );
            await assert.rejects(ctorFailWrapper.start(), /inner ctor boom/);
            assert.strictEqual(ctorEndpointCloses, 1);
            assert.strictEqual(ctorFailWrapper.ready, false);

            // 4. Concurrent onDisconnect + manual stop() closes endpoint once and fires onDisconnect once.
            let disconnectCount = 0;
            let raceEndpointCloses = 0;
            let raceInnerHandlers;
            const raceWrapper = new BridgedOpenOcdWrapper(
                { backendId: "mock-wireless" },
                {
                    onDisconnect: () => {
                        disconnectCount++;
                    }
                },
                {
                    openEndpoint: async () => ({
                        host: "127.0.0.1",
                        port: 5514,
                        close: async () => {
                            raceEndpointCloses++;
                            return true;
                        }
                    }),
                    createInner: (_opts, handlers) => {
                        raceInnerHandlers = handlers;
                        return { start: async () => ({}), stop: async () => true };
                    }
                }
            );
            await raceWrapper.start();
            raceInnerHandlers.onDisconnect(new Error("link dropped"));
            assert.strictEqual(await raceWrapper.stop(), true);
            assert.strictEqual(disconnectCount, 1);
            assert.strictEqual(raceEndpointCloses, 1);

            // 5. DebugLaunch.stopManagedServer treats a false stop() return as PROBE_EXIT_UNCONFIRMED and retains lease.
            const { p, coordinator } = setup();
            p._connectedProbes.assertDriverIdle = () => {};
            p._agentOps.stopReadIfRunning = () => null;
            let falseStopCalls = 0;
            let allowClose = false;
            const falseServer = {
                state: "ready",
                setSamplingEnabled() {},
                async stop() {
                    falseStopCalls++;
                    if (!allowClose) {
                        this.state = "stop-failed";
                        return false;
                    }
                    this.state = "stopped";
                    return true;
                }
            };
            p.debugLaunch.managedServer = falseServer;
            await assert.rejects(p.debugLaunch.stopManagedServer(), { code: "PROBE_EXIT_UNCONFIRMED" });
            assert.strictEqual(p.debugLaunch.managedServer, falseServer);
            assert.strictEqual(coordinator.isActive("debugServer"), true);
            allowClose = true;
            await p.debugLaunch.prepareProbe({ uri: {} });
            assert.strictEqual(falseStopCalls, 2);
            assert.strictEqual(p.debugLaunch.managedServer, null);
            assert.strictEqual(coordinator.isActive("debugServer"), false);
        }
    );

    console.log("debug stop release tests passed");
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
