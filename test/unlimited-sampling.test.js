"use strict";
const assert = require("assert");
const { wait, waitFor } = require("./helpers/wait");
const path = require("path");
const { EventEmitter } = require("events");

const { ManagedOpenOcdSession } = require("../src/liveWatch");
const { SamplingSession } = require("../src/samplingSession");

const { run } = require("../src/samplingWorker");
const { FakeOpenOcdServer } = require("./helpers/fake-openocd-server");

const graph = { name: "graph", address: 0x20000000, size: 4 };
const sidebar = { name: "sidebar", address: 0x20000010, size: 4 };
const plan = (unlimited = true) => ({ graphItems: [graph], sidebarItems: [sidebar], graphIntervalMs: 5, unlimited });
function assertStats(stats, requested, active, reason = null) {
    assert.strictEqual(stats.unlimited, requested);
    assert.strictEqual(stats.unlimitedActive, active);
    assert.strictEqual(stats.unlimitedSuppressedReason, reason);
    assert.strictEqual(typeof stats.hostHoldMs, "number");
    assert(Number.isFinite(stats.hostHoldMs) && stats.hostHoldMs >= 0);
    assert(active ? ["probe", "host"].includes(stats.limitedBy) : stats.limitedBy === null);
    if (stats.consumers) {
        assert.strictEqual(stats.consumers.unlimited, active);
        assert.strictEqual(stats.consumers.graphTargetHz, active ? null : 200);
    }
}

async function testSessionAndFairness() {
    const fake = new FakeOpenOcdServer();
    const samples = [],
        errors = [];
    let skippedMs = 0;
    const session = new ManagedOpenOcdSession(
        { clock: { monotonicMs: () => Number(process.hrtime.bigint()) / 1e6 + skippedMs } },
        {
            onSample: (items, t, consumers) =>
                samples.push({ items, t, consumers, interval: session.effectiveIntervalMs }),
            onError: (error) => errors.push(error)
        }
    );
    try {
        await fake.start();
        fake.seed(graph.address, [1, 2, 3, 4]);
        fake.seed(sidebar.address, [5, 6, 7, 8]);
        fake.readLatencyMs = 1;
        session.tcl.attach(await fake.connect());
        session.setSamplingPlan(plan());
        assertStats(session.stats(), true, true);
        assert.strictEqual(session.stats().limitedBy, "probe");
        assert.strictEqual(session.effectiveIntervalMs, 0);
        assert.strictEqual(session._warmingUp, false);
        await waitFor(() => samples.length >= 8, "unlimited ticks run back-to-back");
        assert(samples.slice(0, 8).every((sample) => sample.interval === 0));
        assert(samples[7].t - samples[0].t < 250, "no 100 ms warm-up floor");
        assert(samples.every((sample) => sample.consumers.graphNames.includes("graph")));
        const misses = session.stats().missedDeadlines;
        for (let index = 0; index < 40; index++) session._recordCycle(500, true, Date.now() + index);
        session._evaluateAdaptiveSchedule();
        assert.strictEqual(session.effectiveIntervalMs, 0, "slow reads never cause unlimited backoff");
        assert.strictEqual(session.stats().missedDeadlines, misses);
        assert.strictEqual(session.stats().p95DurationMs, 500);
        assert(session.stats().actualHz > 0);
        session.setIntervalMs(10);
        assert.strictEqual(session.effectiveIntervalMs, 0, "finite target changes retain unlimited mode");
        session.setIntervalMs(5);

        await waitFor(() => session.busy, "a variable tick owns the socket");
        const order = [];
        const readItems = session._readItems.bind(session);
        const writeBytes = session.writer.writeBytes.bind(session.writer);
        const checked = session.tcl.sendChecked.bind(session.tcl);
        session._readItems = async (...args) => {
            if (args[0][0]?.name === "once") order.push("read");
            if (args[0][0]?.name === "verify") order.push("verify-read");
            return readItems(...args);
        };
        session.writer.writeBytes = async (address, bytes) => {
            order.push("write:" + bytes[0]);
            return writeBytes(address, bytes);
        };
        session.tcl.sendChecked = async (command) => {
            if (command === "[target current] curstate")
                assert.fail("aligned verification must not query target state");
            return checked(command);
        };
        const reads = session.readOnce([{ ...graph, name: "once" }], 500);
        const writes = session.writeAndVerify([{ ...graph, name: "first", bytes: [9, 8, 7, 6] }], 500);
        const verifies = session.writeAndVerify([{ ...graph, name: "verify", bytes: [4, 3, 2, 1] }], 500);
        const idle = session.waitForIdle(500);
        const [readResult, written, verified, idleResult] = await Promise.all([reads, writes, verifies, idle]);
        assert.deepStrictEqual(
            order,
            ["read", "write:9", "verify-read", "write:4", "verify-read"],
            "FIFO transactions cannot starve"
        );
        assert.strictEqual(verified.halted, false);
        assert.deepStrictEqual(readResult[0].bytes, [1, 2, 3, 4]);
        assert.deepStrictEqual(written.after[0].bytes, [9, 8, 7, 6]);
        assert.deepStrictEqual(verified.before[0].bytes, [9, 8, 7, 6]);
        assert.deepStrictEqual(verified.after[0].bytes, [4, 3, 2, 1]);
        assert.strictEqual(idleResult, true);
        assert.strictEqual(fake.maxInFlight, 1);
        assert.deepStrictEqual(errors, []);
        session.setHostHold(true);
        skippedMs += 5;
        const held = session.stats().hostHoldMs;
        assert(held > 0);
        session.setHostHold(false);
        skippedMs += 1050;
        assert.strictEqual(session.stats().hostHoldMs, 0, "hold time ages out of the one-second window");
        assert.strictEqual(session.stats().limitedBy, "probe");
        // Rate-only changes retain calibration, while discarding an old in-flight cycle.
        await waitFor(() => session.busy, "tick in flight before leaving unlimited");
        const durations = session._recentDurations.slice();
        const scheduleNext = session._scheduleNext;
        session._scheduleNext = () => {};
        session.setSamplingPlan(plan(false));
        assertStats(session.stats(), false, false);
        const meanDuration = durations.reduce((sum, duration) => sum + duration, 0) / durations.length;
        assert.strictEqual(session.effectiveIntervalMs, Math.max(5, meanDuration / 0.85));
        assert.strictEqual(session._warmingUp, false);
        assert.deepStrictEqual(session._recentDurations, durations);
        await waitFor(() => !session.busy, "old cycle releases ownership");
        assert.deepStrictEqual(session._recentDurations, durations, "old unlimited cycle is discarded");
        session._scheduleNext = scheduleNext;
        session.setSamplingEnabled(false);
        await session.waitForIdle();
        assert.strictEqual(session.timer, null);
        assert.strictEqual(session._timerResolutionHeld, false);
    } finally {
        await session.stop();
        await fake.stop();
    }
    const debug = new ManagedOpenOcdSession({ mode: "debug" }, {});
    debug.setSamplingPlan(plan());
    assertStats(debug.stats(), true, false, "debug");
    assert.strictEqual(debug.effectiveIntervalMs, 100);
    for (let index = 0; index < 4; index++) debug._recordCycle(4);
    assert.strictEqual(debug.effectiveIntervalMs, 10, "debug retains its 40% adaptive threshold");
    await debug.stop();
    const sidebarOnly = new ManagedOpenOcdSession({}, {});
    sidebarOnly.setSamplingPlan({ ...plan(), graphItems: [] });
    assertStats(sidebarOnly.stats(), true, false);
    assert.strictEqual(sidebarOnly.effectiveIntervalMs, 100);
    await sidebarOnly.stop();
}

async function testArbiterFailures() {
    const session = new ManagedOpenOcdSession({}, {});
    session.samplingEnabled = false;
    session.tcl.socket = {
        destroyed: false,
        write: (_data, callback) => callback?.(),
        destroy() {
            this.destroyed = true;
        }
    };
    assert(session._tryAcquireExclusive());
    const order = [];
    const first = session._acquireExclusive(Date.now() + 1000).then(() => {
        order.push(1);
        assert.strictEqual(session.busy, true);
        assert.strictEqual(session._tryAcquireExclusive(), false);
        session._releaseExclusive();
    });
    const second = session._acquireExclusive(Date.now() + 1000).then(() => {
        order.push(2);
        session._releaseExclusive();
    });
    session._releaseExclusive();
    assert.strictEqual(session._tryAcquireExclusive(), false, "handoff reserves busy before the waiter continuation");
    await Promise.all([first, second]);
    assert.deepStrictEqual(order, [1, 2]);
    assert.strictEqual(session.busy, false);
    assert(session._tryAcquireExclusive());
    const timedOut = session.readOnce([graph], 5);
    await assert.rejects(
        timedOut,
        (error) =>
            error.code === "PROBE_CONNECTION_BUSY_TIMEOUT" &&
            error.message === "Timed out waiting for the sampling connection to become idle"
    );
    await assert.rejects(session.writeAndVerify([{ ...graph, bytes: [1] }], 0), {
        code: "PROBE_CONNECTION_BUSY_TIMEOUT"
    });
    assert.strictEqual(await session.waitForIdle(5), false);
    assert.strictEqual(session._exclusiveWaiters.length, 0);
    session._releaseExclusive();
    session._readItems = async () => {
        throw new Error("read exception");
    };
    await assert.rejects(session.readOnce([graph]), /read exception/);
    assert.strictEqual(session.busy, false);
    session.writer.writeBytes = async () => {
        throw new Error("write exception");
    };
    session._readItems = async (items) => ({ samples: items.map((item) => ({ name: item.name, bytes: [0] })), ok: 1 });
    await assert.rejects(session.writeAndVerify([{ ...graph, bytes: [1, 2, 3, 4] }]), /write exception/);
    assert.strictEqual(session.busy, false);
    const commands = [];
    session.tcl.sendChecked = async (command) => {
        commands.push(command);
        return "running";
    };
    session._readItems = async () => ({ samples: [], ok: 1 });
    await assert.rejects(session.writeAndVerify([{ ...graph, bytes: [1] }]), /write exception/);
    assert.strictEqual(commands.at(-1), "resume", "failed writes still restore running state");
    assert.strictEqual(session.busy, false);
    session.setSamplingPlan(plan());
    session._readItems = async () => {
        throw new Error("tick exception");
    };
    session.setSamplingEnabled(true);
    session._clearSamplingTimer();
    await session._sampleTick();
    assert.strictEqual(session.busy, false, "variable exceptions also release Tcl ownership");
    session.setSamplingEnabled(false);
    assert(session._tryAcquireExclusive());
    session._readItems = async () => ({ samples: [{ name: "graph", bytes: [7] }], ok: 1 });
    const preserved = session.readOnce([graph], 10000);
    session.setSamplingPlan(plan());
    session._releaseExclusive();
    assert.deepStrictEqual((await preserved)[0].bytes, [7], "standalone read waiters survive plan changes");
    session.setSamplingEnabled(false);
    assert(session._tryAcquireExclusive());
    const rejected = assert.rejects(session.readOnce([graph], 10000), /Stopped|stopped/);
    await session.stop();
    await rejected;
    assert.strictEqual(session._exclusiveWaiters.length, 0);
    session._releaseExclusive();
    assert.strictEqual(session.busy, false);
    const lost = new ManagedOpenOcdSession({}, {});
    assert(lost._tryAcquireExclusive());
    const loss = assert.rejects(lost._acquireExclusive(Date.now() + 10000), /socket lost/);
    lost._abortConnection(new Error("socket lost"));
    await loss;
    assert.strictEqual(lost._exclusiveWaiters.length, 0);
    lost._releaseExclusive();
    await lost.stop();
}

async function testWorkerHold(byteLimit = false) {
    const port = new EventEmitter();
    const messages = [];
    port.postMessage = (message) => messages.push(message);
    let session,
        acquired = 0,
        clock = 0,
        monotonic = 1000;
    const payload = [{ name: "graph", bytes: byteLimit ? Buffer.alloc(1024 * 1024) : [1, 2, 3, 4] }];
    run(
        port,
        {},
        (options, handlers) => {
            session = new ManagedOpenOcdSession({ ...options, clock: { monotonicMs: () => monotonic } }, handlers);
            session.tcl.socket = {
                destroyed: false,
                write: (_data, callback) => callback?.(),
                destroy() {
                    this.destroyed = true;
                }
            };
            session._readItems = async () => {
                acquired++;
                return { samples: payload, ok: 1 };
            };
            return session;
        },
        () => clock
    );
    const operation = async (id, method, args) => {
        port.emit("message", { id, method, args, generation: id });
        await waitFor(() => messages.some((message) => message.id === id), method + " worker reply");
        const reply = messages.find((message) => message.id === id);
        assert(!reply.error, reply.error?.message);
        return reply;
    };
    try {
        await operation(1, "setSamplingPlan", [plan()]);
        await waitFor(() => session._hostHold, "soft host hold engages");
        // The clock is frozen, so only the byte or batch-count soft limit engages the hold here.
        assert.strictEqual(acquired, byteLimit ? 2 : 1025, "one posted message plus a bounded queued backlog");
        assert.strictEqual(session.samplingEnabled, true, "host hold does not disable the sampling plan");
        assert.strictEqual(session.timer, null);
        const epoch = session.sampleEpoch;
        session.setSamplingEnabled(true);
        assert.strictEqual(session.sampleEpoch, epoch, "repeated enable preserves a held loop");
        assert.strictEqual(session._hostHold, true);
        const heldCount = acquired;
        // Unlimited ticks run on setImmediate, so a leaking hold would spin many times within 20 ms.
        monotonic += 300;
        await wait(20);
        assert.strictEqual(acquired, heldCount, "host hold prevents new variable ticks");
        const heldStats = (await operation(2, "stats", [])).result;
        assertStats(heldStats, true, true);
        assert.strictEqual(heldStats.limitedBy, "host");
        assert.strictEqual(heldStats.hostHoldMs, 300);
        assert(
            !messages.some((message) => message.event === "onError"),
            "soft hold never reaches the hard error limit"
        );
        port.emit("message", { ack: true });
        assert.strictEqual(session._hostHold, false);
        const drained = messages.filter((message) => message.event === "samples").at(-1);
        assert.strictEqual(drained.batch.length, byteLimit ? 1 : 256, "the backlog drains in bounded chunks");
        for (const batch of drained.batch) {
            assert.strictEqual(batch.samples[0].bytes, payload[0].bytes, "flow control preserves each payload");
            assert.strictEqual(batch.samples[0].t, batch.t, "each batch keeps its own sample timestamp");
            assert.deepStrictEqual(batch.consumers.graphNames, ["graph"]);
            assert.strictEqual(typeof batch.t, "number");
        }
        await waitFor(() => acquired > heldCount, "ack resumes immediate sampling");
        await operation(3, "setSamplingPlan", [plan(false)]);
        assert.strictEqual(session._hostHold, false);
        assert.strictEqual(session.stats().hostHoldMs, 0);
        assert.strictEqual(session.stats().limitedBy, null);
        await operation(4, "stop", []);
        assert.strictEqual(session.timer, null);
        assert.strictEqual(session._exclusiveWaiters.length, 0);
        assert.strictEqual(session._timerResolutionHeld, false);
        assert(!messages.some((message) => message.event === "onError"));
    } finally {
        await session.stop();
        port.emit("close");
    }
}

async function testWaitersSurvivePlans() {
    for (const unlimited of [true, false]) {
        const session = new ManagedOpenOcdSession({}, {});
        session.samplingEnabled = false;
        session.tcl.socket = {
            destroyed: false,
            write: (_data, callback) => callback?.(),
            destroy() {
                this.destroyed = true;
            }
        };
        let value = 1;
        session._readItems = async (items) => ({
            samples: items.map((item) => ({ name: item.name, bytes: [value] })),
            ok: items.length
        });
        session.tcl.sendChecked = async () => "running";
        session.writer.writeBytes = async (_address, bytes) => {
            value = bytes[0];
        };
        assert(session._tryAcquireExclusive());
        const pending = Promise.all([
            session.readOnce([graph]),
            session.writeAndVerify([{ ...graph, bytes: [2] }]),
            session.writeAndVerify([{ ...graph, bytes: [3] }])
        ]);
        pending.catch(() => {});
        try {
            session.setSamplingPlan(plan(unlimited));
            session.setSamplingPlan(plan(!unlimited));
            assert.strictEqual(session._exclusiveWaiters.length, 3, "plan reapplications preserve every queued caller");
            session._releaseExclusive();
            const [readResult, written, verified] = await pending;
            assert.deepStrictEqual(readResult[0].bytes, [1]);
            assert.deepStrictEqual(written.after[0].bytes, [2]);
            assert.deepStrictEqual(verified.before[0].bytes, [2]);
            assert.deepStrictEqual(verified.after[0].bytes, [3]);
            assert.strictEqual(session.busy, false);
        } finally {
            await session.stop();
            await pending.catch(() => {});
            session._releaseExclusive();
        }
    }
}

async function testHostTransport() {
    const fallback = Object.create(SamplingSession.prototype);
    fallback.options = { intervalMs: 5 };
    fallback.mode = "standalone";
    assertStats(fallback.stats(), false, false);
    fallback._samplingPlan = plan();
    assertStats(fallback.stats(), true, true);
    assert.strictEqual(fallback.stats().effectiveIntervalMs, 0);
    fallback.mode = "debug";
    assertStats(fallback.stats(), true, false, "debug");
    fallback.mode = "standalone";
    fallback._samplingPlan = { ...plan(), graphItems: [] };
    assertStats(fallback.stats(), true, false);
    const samples = [];
    const host = new SamplingSession(
        {},
        { onSample: (items, t, consumers) => samples.push({ items, t, consumers }) },
        path.join(__dirname, "helpers/sampling-worker-fixture.js")
    );
    try {
        host.setSamplingPlan(plan());
        await host.start();
        for (const childPid of [2147483647, null]) {
            host.worker.emit("message", { event: "onStatus", state: { childPid }, args: [] });
            assert.strictEqual(host.childPid, childPid);
        }
        const stats = (await host.request("stats")).result;
        assertStats(stats, true, true);
        await waitFor(() => samples.length >= 3, "host receives unchanged unlimited batches");
        assert.deepStrictEqual(samples[0].items[0].bytes, [1, 2, 3, 4]);
        assert.deepStrictEqual(samples[0].consumers.graphNames, ["graph"]);
        host.setSamplingPlan(plan(false));
        assertStats((await host.request("stats")).result, false, false);
        host.setSamplingEnabled(false);
        assert.strictEqual(await host.waitForIdle(), true);
    } finally {
        await host.stop();
    }
}

(async () => {
    await testWaitersSurvivePlans();
    await testSessionAndFairness();
    await testArbiterFailures();
    await testWorkerHold();
    await testWorkerHold(true);
    await testHostTransport();
    console.log("Unlimited sampling, FIFO Tcl ownership and host flow control passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
