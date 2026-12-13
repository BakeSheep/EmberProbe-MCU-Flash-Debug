"use strict";
const assert = require("assert");
const path = require("path");
const { SamplingSession } = require("../src/samplingSession");
const { ManagedOpenOcdSession } = require("../src/liveWatch");
const { EventEmitter } = require("events");
const { run, estimateRuntimeBytes } = require("../src/samplingWorker");
const { MAX_COMPOSITE_BYTES } = require("../src/dwarf/layoutLimits");
const { wait, waitFor } = require("./helpers/wait");
const { scenario } = require("./helpers/scenario");
const { loadModule } = require("./helpers/load-module");
const { WRITE_GUARD } = require("../src/writeAccess");
const { createBridgedOpenOcdFacets } = require("../src/backends/openocd/bridgedFacets");
const { OpenOcdDebugController } = require("../src/services/debugServerController");

async function testTargetEpochDelivery() {
    const outbound = [];
    let runtimeHandlers;
    let finishSnapshot;
    const runtime = {
        targetEpoch: 7,
        samplingEnabled: false,
        stopped: false,
        stats: () => ({}),
        invalidateTarget() {
            this.targetEpoch++;
        },
        rttControl() {
            const targetEpoch = this.targetEpoch;
            return new Promise((resolve) => {
                finishSnapshot = () => resolve({ snapshot: { targetEpoch, channels: [] } });
            });
        }
    };
    class FakeWorker extends EventEmitter {
        constructor() {
            super();
            this.port = new EventEmitter();
            this.port.postMessage = (message) => outbound.push(message);
            run(this.port, {}, (_options, handlers) => {
                runtimeHandlers = handlers;
                return runtime;
            });
        }
        postMessage(message) {
            this.port.emit("message", message);
        }
    }
    const { SamplingSession: ProxySession } = loadModule("src/samplingSession.js", {
        worker_threads: { Worker: FakeWorker }
    });
    const session = new ProxySession({});
    const deliver = (message) => session.worker.emit("message", message);
    const initial = session.request("stats");
    await Promise.resolve();
    const initialMessage = outbound.shift();
    assert.strictEqual(initialMessage.state.targetEpoch, 7);
    assert.strictEqual(initialMessage.state.targetInvalidations, 0);
    deliver(initialMessage);
    await initial;
    assert.strictEqual(session.targetEpoch, 7);
    const pending = session.rttControl({ operation: "snapshot" });
    session.invalidateTarget();
    assert.strictEqual(session.targetEpoch, 8, "host invalidation takes effect before worker state delivery");
    session.invalidateTarget();
    assert.strictEqual(session.targetEpoch, 9, "concurrent invalidations each advance the epoch once");
    deliver(initialMessage);
    assert.strictEqual(session.targetEpoch, 9, "old worker state cannot roll back pending host invalidations");
    await Promise.resolve();
    assert.deepStrictEqual(
        outbound.map((message) => message.state.targetInvalidations),
        [2, 2]
    );
    finishSnapshot();
    await Promise.resolve();
    const snapshotMessage = outbound.pop();
    assert.strictEqual(snapshotMessage.result.snapshot.targetEpoch, 7);
    assert.strictEqual(snapshotMessage.state.targetEpoch, 9);
    deliver(snapshotMessage);
    assert.strictEqual((await pending).snapshot.targetEpoch, 7);
    assert.strictEqual(session.targetEpoch, 9, "an old snapshot remains distinguishable from the current target");
    for (const response of outbound.splice(0).reverse()) deliver(response);
    assert.strictEqual(session.targetEpoch, 9, "acknowledgments do not increment the epoch a second time");
    runtime.invalidateTarget();
    runtimeHandlers.onStatus({});
    deliver(outbound.shift());
    assert.strictEqual(session.targetEpoch, 10, "worker-side target invalidations propagate through event state");
    deliver(initialMessage);
    assert.strictEqual(session.targetEpoch, 10, "late older response state cannot undo an observed worker epoch");
    const direct = session.request("invalidateTarget");
    assert.strictEqual(session.targetEpoch, 11, "direct invalidation requests use the same immediate host guard");
    await Promise.resolve();
    deliver(outbound.shift());
    await direct;
    assert.strictEqual(session.targetEpoch, 11);
    assert.strictEqual(session.pending.size, 0);
}

function testRuntimeAccounting() {
    const tree = {
        kind: "class",
        typeName: "Sensor",
        members: Array.from({ length: 100 }, (_, i) => ({
            kind: "scalar",
            name: "value" + i,
            type: "f32",
            value: i / 3,
            valueText: String(i / 3),
            address: 0x20000000 + i * 4
        }))
    };
    const estimate = estimateRuntimeBytes(tree);
    assert.ok(estimate >= Buffer.byteLength(JSON.stringify(tree)));
    assert.ok(estimate < MAX_COMPOSITE_BYTES, "valid runtime trees fit the metadata budget");
    assert.strictEqual(estimateRuntimeBytes("中🙂"), 16 + "中🙂".length * 2);
    const diagnostic = { code: "LIVE_ADDRESS_NOT_RAM", message: "Refusing to read an invalid address" };
    assert.ok(estimateRuntimeBytes(diagnostic) >= Buffer.byteLength(JSON.stringify(diagnostic)));
    const oversized = 16 * 1024 * 1024 + 1;
    assert.strictEqual(estimateRuntimeBytes({ valueText: "x".repeat(MAX_COMPOSITE_BYTES) }), oversized);
    assert.strictEqual(
        estimateRuntimeBytes(Array(20000).fill(0)),
        oversized,
        "work is bounded even for malformed trees"
    );
    const cycle = {};
    cycle.self = cycle;
    assert.strictEqual(estimateRuntimeBytes(cycle), oversized);
    Object.defineProperty(tree, "toJSON", { value: () => assert.fail("runtime accounting must not serialize") });
    assert.strictEqual(estimateRuntimeBytes(tree), estimate);

    const port = new EventEmitter();
    const events = [],
        pauses = [];
    port.postMessage = (message) => events.push(message);
    let handlers;
    const session = {
        samplingEnabled: true,
        stopped: false,
        server: { child: { pid: 4321 } },
        stop() {},
        setSamplingEnabled(value) {
            this.samplingEnabled = value;
            pauses.push(value);
        }
    };
    run(port, {}, (_config, nextHandlers) => {
        handlers = nextHandlers;
        return session;
    });
    handlers.onSample([{ name: "scalar", bytes: Buffer.alloc(4) }], 1);
    const pendingTree = { kind: "scalar", valueText: "x".repeat(512 * 1024) };
    for (let i = 0; i < 15; i++) handlers.onSample([{ name: "runtime", runtimeTree: pendingTree, diagnostic }], i + 2);
    assert.deepStrictEqual(pauses, [], "runtime batches below 16 MiB remain enabled while waiting for an ack");
    handlers.onSample([{ name: "runtime", runtimeTree: pendingTree, diagnostic }], 17);
    assert.deepStrictEqual(pauses, [], "structural bytes drop the oldest backlog instead of pausing sampling");
    assert.strictEqual(events.at(-1).event, "onError");
    assert.strictEqual(events.at(-1).args[0].code, "SAMPLING_HOST_BACKLOG");
    assert.strictEqual(
        events.at(-1).state.childPid,
        4321,
        "the host learns the OpenOCD pid to end it if the Worker dies"
    );
    handlers.onSample([{ name: "runtime", runtimeTree: pendingTree, diagnostic }], 18);
    assert.strictEqual(events.filter((event) => event.event === "onError").length, 1, "one notice per busy episode");
    port.emit("message", { ack: true });
    const delivered = events.at(-1);
    assert.strictEqual(delivered.event, "samples");
    assert.deepStrictEqual(delivered.batch[0].gap, { startT: 2, endT: 3, batches: 2 }, "dropped batches form one gap");
    assert.strictEqual(delivered.batch.length, 2, "a large backlog drains in bounded chunks");
    assert.strictEqual(delivered.batch[1].t, 4);
    assert.strictEqual(
        delivered.batch[1].samples[0].runtimeTree,
        pendingTree,
        "accounting preserves the payload shape"
    );
    assert.deepStrictEqual(Object.keys(delivered.batch[1]).sort(), ["consumers", "generation", "samples", "t"]);
    session.server.child = null;
    handlers.onStatus({ key: "live.samplingReconnecting" });
    assert.strictEqual(events.at(-1).state.childPid, null, "a retired child PID is cleared during recovery");
    port.emit("close");
}
(async () => {
    await scenario(
        "A rejected built-in startup terminates its isolated Worker before releasing liveStart",
        async () => {
            const { createProvider } = require("./helpers/load-provider");
            const { CACHE_KEYS } = require("../src/cacheKeys");
            const fixture = createProvider();
            const { provider, context } = fixture;
            let session;
            try {
                await context.workspaceState.update(CACHE_KEYS.debugger, "cmsis-dap.cfg");
                await context.workspaceState.update(CACHE_KEYS.mcuCore, "gd32vf103.cfg");
                provider._probeConnectionService.prepare = async () => ({});
                provider._resolveOpenOcdPath = async () => "unused";
                provider._resolveTclPort = async () => 6666;
                provider._sampling.activeReadPlan = () => [{ name: "tick", address: 0x20000000, size: 4 }];
                provider._sampling._ManagedOpenOcdSession = class {
                    constructor(options, handlers) {
                        session = new ManagedOpenOcdSession(options, handlers);
                        return session;
                    }
                };
                await assert.rejects(provider._sampling.start(), { code: "LIVE_MEMORY_UNSUPPORTED" });
                assert.strictEqual(session.exited, true);
                assert.strictEqual(provider._sampling.session, null);
                assert.strictEqual(provider._probeCoordinator.anyActive(), false);
            } finally {
                if (session && !session.exited) await session.stop();
                await fixture.dispose();
            }
        }
    );

    await scenario("Worker stop drains only the last enabled plan and forwards explicit discard", async () => {
        for (const discardPending of [false, true]) {
            const frames = [];
            const session = new SamplingSession(
                { backendId: "test-drain" },
                {
                    onSampleFrames: (batch) => frames.push(...batch.map((frame) => frame.t))
                },
                path.join(__dirname, "helpers/sampling-worker-fixture.js")
            );
            try {
                await session.start();
                session.setSamplingPlan({});
                session.setSamplingEnabled(true);
                session.setDeliveryHold(true);
                session.setSamplingPlan({});
                await session.request("stats");
                assert.strictEqual(await session.stop({ discardPending }), true);
                assert.deepStrictEqual(frames, discardPending ? [] : [2]);
            } finally {
                if (!session.exited) await session.stop({ discardPending: true });
            }
        }
    });

    await scenario(
        "target epochs survive delayed snapshots, stale state and concurrent invalidations",
        testTargetEpochDelivery
    );
    testRuntimeAccounting();
    const ticks = [],
        errors = [];
    const session = new SamplingSession(
        { intervalMs: 20 },
        { onSample: (samples, t, consumers) => ticks.push({ samples, t, consumers }), onError: (e) => errors.push(e) },
        path.join(__dirname, "helpers/sampling-worker-fixture.js")
    );
    const plan = [{ name: "value", address: 0x20000000, size: 4 }];
    try {
        session.setWatch(plan);
        await session.start();
        session.setPauseReason("archive_backpressure");
        assert.strictEqual((await session.request("stats")).result.pauseReason, "archive_backpressure");
        session.setPauseReason(null);
        // The worker accepts target invalidation without pausing the sampling clock.
        const targetEpoch = session.targetEpoch;
        session.invalidateTarget();
        assert.strictEqual(session.targetEpoch, targetEpoch + 1, "the proxy invalidates synchronously");
        const invalidated = await session.request("stats");
        assert.strictEqual(invalidated.state.targetEpoch, targetEpoch + 1);
        assert.strictEqual(session.targetEpoch, targetEpoch + 1, "worker acknowledgment preserves the epoch");
        assert.strictEqual((await session.request("invalidateTarget", [])).result, undefined);
        assert.strictEqual(session.targetEpoch, targetEpoch + 2);
        await waitFor(() => ticks.length >= 2, "the Worker starts sampling");
        const begin = Date.now();
        // Model a synchronous ELF parse/build extension blocking the extension host.
        while (Date.now() - begin < 600) {
            Math.sqrt(Date.now());
        }
        const end = Date.now();
        // Ticks acquired during the stall queue up behind it; the first later tick means they have all arrived.
        await waitFor(() => ticks.some((tick) => tick.t > end), "the Worker delivers the stalled ticks");
        const during = ticks.filter((tick) => tick.t >= begin && tick.t <= end);
        assert.ok(during.length >= 5, `Sampling continued during host stall: ${during.length} ticks`);
        assert.deepEqual(during[0].samples[0].bytes, [1, 2, 3, 4]);
        session.setSamplingEnabled(false);
        await session.waitForIdle();
        await wait(50);
        const stoppedAt = ticks.length;
        // Three sampling intervals.
        await wait(60);
        assert.equal(ticks.length, stoppedAt);
        assert.deepEqual((await session.readOnce(plan))[0].bytes, [1, 2, 3, 4]);
        const peripheral = await session.peripheralTransaction({
            reads: [{ address: 0x40000000, size: 2 }],
            writes: [{ address: 0x40000000, size: 2, expected: [0, 0], bytes: [0x34, 0x12] }]
        });
        assert.deepStrictEqual(peripheral.reads, [[0, 0]]);
        assert.deepStrictEqual(peripheral.writes[0].readBack, [0x34, 0x12]);
        const transaction = await session.writeAndVerify([
            { name: "value", address: 0x20000000, bytes: [7, 8, 9, 10] }
        ]);
        assert.deepEqual(transaction.after[0].bytes, [7, 8, 9, 10]);
        assert.strictEqual(transaction.halted, false, "Worker result preserves the non-halting transaction indicator");
        await scenario(
            "Serialize dynamic write descriptors and target generations through the real Worker",
            async () => {
                const items = [{ name: "dynamic", address: 0x20000010, bytes: [4, 3, 2, 1] }];
                const checks = [{ address: 0x20000000, bytes: [7, 8, 9, 10] }];
                const expectedEpoch = session.targetEpoch;
                assert.deepStrictEqual(
                    (await session.writeAndVerify(items, 5000, checks, expectedEpoch)).after[0].bytes,
                    items[0].bytes
                );
                const guard = new Int32Array(new SharedArrayBuffer(4));
                Atomics.store(guard, 0, WRITE_GUARD.cancelled);
                await assert.rejects(
                    session.writeAndVerify([{ ...items[0], bytes: [0, 0, 0, 0] }], 5000, checks, expectedEpoch, guard),
                    { code: "SIDEBAR_WRITE_CANCELLED" }
                );
                await assert.rejects(
                    session.writeAndVerify(items, 5000, [{ ...checks[0], bytes: [0, 0, 0, 0] }]),
                    (error) => error.code === "WRITE_TARGET_CHANGED" && error.details.written === false
                );
                session.invalidateTarget();
                await assert.rejects(session.writeAndVerify(items, 5000, checks, expectedEpoch), {
                    code: "WRITE_TARGET_CHANGED"
                });
                assert.deepStrictEqual(
                    (await session.readOnce([{ name: "dynamic", address: 0x20000010, size: 4 }]))[0].bytes,
                    items[0].bytes
                );
            }
        );
        session.setIntervalMs(40);
        session.setSamplingEnabled(true);
        await waitFor(() => ticks.length > stoppedAt, "sampling resumes at the new interval");
        const beforePlan = ticks.length;
        session.setSamplingPlan({
            graphItems: [{ ...plan[0], name: "graph" }],
            sidebarItems: plan,
            graphIntervalMs: 1000
        });
        const layered = () => ticks.slice(beforePlan).filter((tick) => tick.consumers);
        const sidebarTicks = () => layered().filter((tick) => tick.consumers.sidebarNames.includes("value"));
        await waitFor(() => sidebarTicks().length >= 5, "sidebar ticks follow the layered plan");
        assert.strictEqual(
            layered().filter((tick) => tick.consumers.graphNames.includes("graph")).length,
            1,
            "worker delivery preserves the plan generation and avoids graph points from sidebar ticks"
        );
        assert.deepEqual(errors, []);
        await assert.rejects(session.request("invalid"), /Unknown sampling operation/);
        console.log(`Worker isolation: ${during.length} acquired ticks during ${end - begin} ms host stall`);
    } finally {
        await session.stop();
    }
    await assert.rejects(session.readOnce(plan), /stopped/);
    const local = new ManagedOpenOcdSession({}, {});
    local.tcl.socket = { destroyed: false };
    local.setSamplingEnabled(true);
    const timer = local.timer,
        epoch = local.sampleEpoch;
    local.setSamplingEnabled(true);
    assert.equal(local.timer, timer, "repeated enable must not restart the sampling clock");
    assert.equal(local.sampleEpoch, epoch, "repeated enable must not cancel an in-flight cycle");
    local.setSamplingEnabled(false);
    local.tcl.socket = null;
    await local.stop();

    await scenario(
        "Step 4 (B6): Real Worker dispatch routes standalone mock-wireless sampling to its own factory while bridged RTT and Debug route to OpenOCD Worker",
        async () => {
            const routingWorker = path.join(__dirname, "helpers/worker-routing-fixture.js");
            const bridgeId = "mock-wireless";
            const standalone = new SamplingSession(
                { backendId: bridgeId, workerFactoryId: bridgeId },
                {},
                routingWorker
            );
            try {
                assert.strictEqual(standalone.backendId, bridgeId);
                assert.strictEqual(standalone.workerFactoryId, bridgeId);
                await standalone.start();
                const standaloneStats = (await standalone.request("stats")).result;
                assert.strictEqual(standaloneStats.factoryUsed, bridgeId);
                assert.strictEqual(standaloneStats.businessBackendId, bridgeId);
                assert.strictEqual(standaloneStats.workerFactoryId, bridgeId);
            } finally {
                await standalone.stop();
            }

            let openedEndpoints = 0;
            let closedEndpoints = 0;
            const facets = createBridgedOpenOcdFacets(
                {},
                {
                    backendId: bridgeId,
                    prepareConnection: async () => ({}),
                    withEndpoint: async (_p, fn) => fn({ host: "127.0.0.1", port: 5511 }),
                    openEndpoint: async () => {
                        openedEndpoints++;
                        return {
                            host: "127.0.0.1",
                            port: 5512,
                            close: async () => {
                                closedEndpoints++;
                                return true;
                            }
                        };
                    }
                }
            );

            // Real Worker path for bridged RTT own session (isolated: true).
            class IsolatedRttSession {
                constructor(options, handlers) {
                    return new SamplingSession(options, handlers, routingWorker);
                }
            }
            const bridgedRtt = facets.rtt.createOwnSession(
                { backendId: bridgeId, isolated: true },
                {},
                IsolatedRttSession
            );
            try {
                await bridgedRtt.start();
                const rttStats = (await bridgedRtt._inner.request("stats")).result;
                assert.strictEqual(rttStats.factoryUsed, "openocd");
                assert.strictEqual(rttStats.businessBackendId, bridgeId);
                assert.strictEqual(rttStats.workerFactoryId, "openocd");
                assert.strictEqual(bridgedRtt._inner.backendId, bridgeId);
                assert.strictEqual(bridgedRtt._inner.workerFactoryId, "openocd");
            } finally {
                await bridgedRtt.stop();
            }

            // Real Worker path for bridged Debug controller (OpenOcdDebugController + isolated SamplingSession).
            class IsolatedDebugController extends OpenOcdDebugController {
                constructor(options, handlers) {
                    super(options, handlers, {
                        resolveLaunch: () => ({
                            executable: "openocd",
                            scriptsRoot: "/scripts",
                            probePath: "/scripts/interface/cmsis-dap-tcp.cfg",
                            targetPath: "/scripts/target/stm32f4x.cfg"
                        }),
                        createRuntime: (settings, callbacks) => new SamplingSession(settings, callbacks, routingWorker)
                    });
                }
            }
            const bridgedDebug = facets.debug.createServer(
                {
                    backendId: bridgeId,
                    isolated: true,
                    executable: "openocd",
                    probe: "cmsis-dap-tcp.cfg",
                    target: "stm32f4x.cfg",
                    port: 6666,
                    gdbPort: 3333
                },
                {},
                { OpenOcdDebugController: IsolatedDebugController }
            );
            try {
                await bridgedDebug.start();
                const debugStats = (await bridgedDebug._inner.runtime.request("stats")).result;
                assert.strictEqual(debugStats.factoryUsed, "openocd");
                assert.strictEqual(debugStats.businessBackendId, bridgeId);
                assert.strictEqual(debugStats.workerFactoryId, "openocd");
                assert.strictEqual(bridgedDebug._inner.runtime.backendId, bridgeId);
                assert.strictEqual(bridgedDebug._inner.runtime.workerFactoryId, "openocd");
            } finally {
                await bridgedDebug.stop();
            }
            assert.strictEqual(openedEndpoints, 2);
            assert.strictEqual(closedEndpoints, 2);

            // Unknown workerFactoryId fails cleanly inside Worker dispatch with BACKEND_NOT_FOUND.
            const invalid = new SamplingSession(
                { backendId: bridgeId, workerFactoryId: "missing-factory" },
                {},
                routingWorker
            );
            await assert.rejects(invalid.start(), { code: "BACKEND_NOT_FOUND" });
            if (!invalid.exited) await invalid.stop().catch(() => {});
        }
    );

    await scenario(
        "Step 6A: Worker policy defaults disable recordConnectionSuccess and incremental Worker capabilities cannot wipe host policy",
        async () => {
            const { DEFAULT_SESSION_CAPABILITIES, normalizeSessionCapabilities } = require("../src/backends/contract");
            const { DEFAULT_WORKER_POLICY, getWorkerSessionDefaults } = require("../src/backends/workerRegistry");

            assert.strictEqual(DEFAULT_SESSION_CAPABILITIES.recordConnectionSuccess, false);
            assert.strictEqual(normalizeSessionCapabilities({}).recordConnectionSuccess, false);
            assert.strictEqual(
                normalizeSessionCapabilities({ recordConnectionSuccess: true }).recordConnectionSuccess,
                true
            );
            assert.strictEqual(DEFAULT_WORKER_POLICY.recordConnectionSuccess, false);
            assert.strictEqual(getWorkerSessionDefaults("openocd").sessionPolicy.recordConnectionSuccess, true);
            assert.strictEqual(getWorkerSessionDefaults("xrdap").sessionPolicy.recordConnectionSuccess, true);
            assert.strictEqual(getWorkerSessionDefaults("probe-rs").sessionPolicy.recordConnectionSuccess, false);
            assert.strictEqual(getWorkerSessionDefaults("unknown-custom").sessionPolicy.recordConnectionSuccess, false);

            const routingWorker = path.join(__dirname, "helpers/worker-routing-fixture.js");
            const session = new SamplingSession(
                {
                    backendId: "mock-wireless",
                    workerFactoryId: "mock-wireless",
                    mode: "debug",
                    capabilities: { drainOnStop: true, noWriteHaltRisk: true },
                    sessionPolicy: {
                        recordConnectionSuccess: false,
                        validateManagedWrites: true,
                        requiresElfIdentityCheck: true,
                        runtimePointerRanges: true,
                        batchedFrames: true
                    },
                    workerCapabilitiesUpdate: {
                        read: true,
                        write: true,
                        recordConnectionSuccess: true,
                        validateManagedWrites: false,
                        requiresElfIdentityCheck: false
                    }
                },
                {},
                routingWorker
            );
            try {
                await session.start();
                assert.strictEqual(session.capabilities.read, true);
                assert.strictEqual(session.capabilities.write, true);
                assert.strictEqual(
                    session.capabilities.drainOnStop,
                    true,
                    "incremental worker capabilities must not wipe host initial capabilities"
                );
                assert.strictEqual(
                    session.capabilities.noWriteHaltRisk,
                    true,
                    "incremental worker capabilities must not wipe noWriteHaltRisk"
                );
                assert.strictEqual(session.sessionPolicy.recordConnectionSuccess, false);
                assert.strictEqual(session.capabilities.recordConnectionSuccess, false);
                assert.strictEqual(session.sessionPolicy.validateManagedWrites, true);
                assert.strictEqual(session.capabilities.validateManagedWrites, true);
                // validateManagedWrites: true rejects invalid debug write plan before sending to Worker.
                await assert.rejects(
                    session.writeAndVerify([{ name: "bad", address: 0x20000001, bytes: [1, 2, 3, 4] }]),
                    { code: "RUNTIME_WRITE_DISABLED" }
                );
            } finally {
                await session.stop();
            }
        }
    );
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
