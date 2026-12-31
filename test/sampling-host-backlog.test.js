"use strict";
const assert = require("assert");

const { EventEmitter } = require("events");
const { run } = require("../src/samplingWorker");
const { scenario } = require("./helpers/scenario");

const { SamplingCoordinator } = require("../src/services/samplingCoordinator");

const { loadProvider } = require("./helpers/load-provider");

const graph = { graphNames: ["g"], sidebarNames: [] };
const sidebar = { graphNames: [], sidebarNames: ["a", "b"] };
const tick = () => new Promise((resolve) => setImmediate(resolve));

// Drives samplingWorker.run with a fake session and a controllable monotonic clock.
function harness({ unlimited = false } = {}) {
    const port = new EventEmitter();
    const messages = [];
    port.postMessage = (message) => messages.push(message);
    const holds = [];
    let handlers,
        clock = 0;
    const session = {
        samplingEnabled: true,
        stopped: false,
        unlimitedActive: unlimited,
        stats: () => ({ actualHz: 1 }),
        setHostHold: (held) => holds.push(held),
        setSamplingEnabled(value) {
            this.samplingEnabled = value;
        },
        setSamplingPlan() {},
        stop() {}
    };
    run(
        port,
        {},
        (_config, next) => {
            handlers = next;
            return session;
        },
        () => clock
    );
    return {
        port,
        messages,
        holds,
        session,
        sample: (t, consumers, samples = [{ name: "g", bytes: [1, 2, 3, 4] }]) =>
            handlers.onSample(samples, t, consumers),
        gap: (marker) => handlers.onSampleGap(marker),
        advance: (ms) => (clock += ms),
        ack: () => port.emit("message", { ack: true }),
        posted: () => messages.filter((message) => message.event === "samples"),
        errors: () => messages.filter((message) => message.event === "onError"),
        async request(id, method, args = []) {
            port.emit("message", { id, method, args, generation: 0 });
            await tick();
            return messages.find((message) => message.id === id);
        }
    };
}

function testSidebarCoalescing() {
    const h = harness();
    h.sample(1, graph);
    h.sample(2, sidebar, [
        { name: "a", bytes: [1] },
        { name: "b", bytes: [1] }
    ]);
    h.sample(3, graph);
    h.sample(4, sidebar, [{ name: "a", bytes: [2] }]);
    h.ack();
    const delivered = h.posted()[1].batch;
    assert.deepStrictEqual(
        delivered.map((batch) => batch.t),
        [3, 4],
        "graph ticks stay; queued sidebar-only ticks collapse into the newest"
    );
    assert.deepStrictEqual(
        delivered[1].samples.map((sample) => [sample.name, sample.bytes[0]]),
        [
            ["b", 1],
            ["a", 2]
        ],
        "each sidebar variable keeps its latest value"
    );
}

async function testProviderWiring() {
    const P = loadProvider();
    const calls = [];
    const gap = Object.create(P.prototype);
    gap._chartHistory = {
        failed: null,
        request: (method, args) => {
            calls.push([method, ...args]);
            return Promise.resolve({});
        }
    };
    gap._debugSamplingScope = (key) => "scope:" + key;
    gap._historyFeed.flushAppend = (entry) => calls.push(["flush", entry.watchKey]);
    gap._livePanels = new Map([
        ["a", { watchKey: "a", historySignature: "x" }],
        ["b", { watchKey: "b" }],
        ["c", { watchKey: "c", historySignature: "y", _historyRestoreTask: {} }]
    ]);
    gap._sampling.handleSampleGap();
    assert.deepStrictEqual(calls, [
        ["flush", "a"],
        ["markGap", "scope:a"]
    ]);

    const sidebarGapNotices = [];
    let holdResetCount = 0;
    gap._latestSidebarSamples = new Map([["x", { name: "x", value: 1 }]]);
    gap._runtimeSampleHold = { reset: () => holdResetCount++ };
    gap._webviewView = { webview: { postMessage: (message) => sidebarGapNotices.push(message) } };
    gap._sampling._sidebarFrames.push({ t: 10, scalars: [{ name: "x", value: 1 }], composites: [] });
    gap._sampling.handleSampleGap({ sidebar: true, chart: false });
    assert.strictEqual(gap._latestSidebarSamples.size, 0);
    assert.strictEqual(holdResetCount, 1);
    assert.deepStrictEqual(sidebarGapNotices, [
        { type: "sidebarSampleBatch", frames: [{ t: 10, scalars: [{ name: "x", value: 1 }], composites: [] }] },
        { type: "sidebarSampleBatch", frames: [{ gap: true }] }
    ]);
    assert.strictEqual(calls.length, 2, "chart=false sidebar gap does not trigger chart history markGap");

    const make = (session, hasDebugSession = !session) => {
        const p = Object.create(P.prototype);
        const rows = [];
        Object.assign(p, {
            _samplingCoordinator: new SamplingCoordinator(),
            _debugBridge: { hasSession: hasDebugSession, setIntent() {} },
            _liveWatchService: {},
            _samplingArchive: {},
            _postConsumerStatuses() {}
        });
        Object.assign(p.debugLaunch, { managedServer: null });
        Object.assign(p._sampling, {
            intent: true,
            session: session,
            handleRawSamples: (samples) => rows.push(samples),
            status: () => ({})
        });
        Object.assign(p._sampling, { activeReadPlan: () => [{ name: "v" }] });
        return { p, rows };
    };
    const live = {
        enables: [],
        holds: [],
        reasons: [],
        setSamplingEnabled(value) {
            this.enables.push(value);
        },
        setDeliveryHold(held) {
            this.holds.push(held);
        },
        setPauseReason(reason) {
            this.reasons.push(reason);
        }
    };
    const worker = make(live);
    worker.p._sampling.setArchiveBackpressure(true);
    worker.p._sampling.setArchiveBackpressure(false);
    assert.deepStrictEqual(live.enables, [], "archive backpressure leaves Worker sampling running");
    assert.deepStrictEqual(live.holds, [true, false]);
    assert.deepStrictEqual(live.reasons, ["archive_backpressure", null]);
    assert.deepStrictEqual(worker.rows, [], "held Worker samples need no empty gap row");
    const dap = make(null);
    dap.p._sampling.setArchiveBackpressure(true);
    dap.p._sampling.setArchiveBackpressure(false);
    assert.strictEqual(dap.rows.length, 1, "host-driven sampling still marks its paused interval");
    assert.strictEqual(dap.rows[0][0].bytes, null);
    const idle = make(null, false);
    idle.p._sampling.setArchiveBackpressure(true);
    idle.p._sampling.setArchiveBackpressure(false);
    assert.deepStrictEqual(idle.rows, [], "no active debug session means no synthetic gap row");
}

(async () => {
    scenario("Age eviction combines a probe gap and lost graph data before the surviving batch", () => {
        const h = harness();
        h.sample(1, graph);
        h.gap({ startT: 2, endT: 3, reason: "probe_ring_overflow", droppedFrames: 1 });
        h.sample(4, graph);
        h.advance(30001);
        h.sample(5, graph);
        h.ack();
        const [marker, next] = h.posted()[1].batch;
        assert.deepStrictEqual(marker.gap, {
            startT: 2,
            endT: 4,
            reason: "probe_ring_overflow",
            droppedFrames: 1,
            batches: 1
        });
        assert.strictEqual(next.t, 5);
    });
    testSidebarCoalescing();
    await testProviderWiring();
    console.log("sampling host backlog tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
