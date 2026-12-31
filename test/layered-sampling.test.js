"use strict";
const assert = require("assert");
const { MultiRatePlan } = require("../src/services/multiRatePlan");
const { ManagedOpenOcdSession } = require("../src/liveWatch");
const { LiveWatchService } = require("../src/services/liveWatchService");
const { loadProvider } = require("./helpers/load-provider");
const { FakeClock } = require("./helpers/fake-clock");
const { scenario } = require("./helpers/scenario");
const item = (name, size = 4) => ({ name, address: 0x20000000, size });
const read = (items) => ({
    samples: items.map((entry) => ({ name: entry.name, bytes: Buffer.alloc(entry.size) })),
    ok: items.length
});

async function sampleMixedLoad(
    graphIntervalMs,
    graphDurationMs,
    sidebarDurationMs,
    mergedDurationMs = graphDurationMs + sidebarDurationMs
) {
    const clock = new FakeClock();
    const graph = [],
        sidebar = [];
    const session = new ManagedOpenOcdSession(
        { clock: { now: clock.now, monotonicMs: clock.now, sampleNow: clock.now } },
        {
            onSample(samples, t, due) {
                if (due.graphNames.length) graph.push(t);
                if (due.sidebarNames.length) sidebar.push(samples.find((sample) => sample.name === "sidebar").t);
            }
        }
    );
    let delay;
    session._scheduleNext = (value) => (delay = value);
    session.setSamplingPlan({ graphItems: [item("graph")], sidebarItems: [item("sidebar")], graphIntervalMs });
    session.tcl.socket = { destroyed: false };
    session._warmUp(graphDurationMs);
    session._readItems = async (items) => {
        await clock.advance(
            items.length > 1 ? mergedDurationMs : items[0].name === "graph" ? graphDurationMs : sidebarDurationMs
        );
        return read(items);
    };
    const start = clock.now();
    while (clock.now() < start + 11000) {
        await session._sampleTick(true);
        await clock.advance(delay);
    }
    const steadyGraph = graph.filter((t) => t >= start + 1000);
    const gaps = steadyGraph
        .slice(1)
        .map((t, index) => t - steadyGraph[index])
        .sort((a, b) => a - b);
    return {
        start,
        sidebar,
        graphHz: (gaps.length * 1000) / (steadyGraph.at(-1) - steadyGraph[0]),
        gaps,
        stats: session.stats()
    };
}

(async () => {
    for (const hz of [0.1, 10, 20, 30, 200]) {
        const plan = new MultiRatePlan({
            graphItems: [item("graph"), item("shared", 8)],
            sidebarItems: [item("sidebar"), item("shared")],
            graphIntervalMs: Math.round(1000 / hz)
        });
        let graphTicks = 0,
            sidebarTicks = 0,
            sideReads = 0,
            sharedReads = 0;
        for (let time = 0; time < 10000; time++) {
            const due = plan.due(time, plan.intervalMs);
            if (due.graphNames.length) graphTicks++;
            if (due.sidebarNames.length) sidebarTicks++;
            assert.strictEqual(new Set(due.items.map((entry) => entry.name)).size, due.items.length);
            sideReads += due.items.filter((entry) => entry.name === "sidebar").length;
            sharedReads += due.items.filter((entry) => entry.name === "shared").length;
            const samples = plan.deliver(
                due.items.map((entry) => ({ name: entry.name, bytes: Buffer.alloc(entry.size) })),
                time,
                due
            );
            for (const sample of samples) assert.ok(sample.t <= time);
        }
        assert.ok(sidebarTicks >= 200 && sidebarTicks <= 201, `sidebar piggy-back at ${hz} Hz`);
        assert.strictEqual(sideReads, sidebarTicks, `sidebar-only reads are fresh at ${hz} Hz`);
        assert.strictEqual(graphTicks, Math.ceil(10000 / Math.round(1000 / hz)));
        assert.ok(sharedReads <= graphTicks + sidebarTicks);
        assert.ok(sharedReads >= graphTicks);
        assert.strictEqual(plan.items.find((entry) => entry.name === "shared").size, 8);
    }
    for (const nextInterval of [5, 1000]) {
        const changing = new ManagedOpenOcdSession({}, {});
        changing.setSamplingPlan({
            graphItems: [item("graph")],
            sidebarItems: [item("sidebar")],
            graphIntervalMs: 10000
        });
        changing.ratePlan.due(1000, 50);
        const sidebarDeadline = changing.ratePlan.nextSidebar;
        changing.setIntervalMs(nextInterval);
        assert.strictEqual(changing.ratePlan.nextSidebar, sidebarDeadline, "rate changes preserve the sidebar phase");
        assert.deepStrictEqual(
            changing.ratePlan.due(1001, changing.targetIntervalMs).graphNames,
            ["graph"],
            "a higher graph frequency takes effect before the old ten-second deadline"
        );
        assert.strictEqual(
            changing.ratePlan.nextSidebar,
            sidebarDeadline,
            "piggy-back is limited to half the shorter period, so a sidebar deadline 49 ms away keeps its own tick"
        );
        const graphDeadline = changing.ratePlan.nextGraph;
        changing.setIntervalMs(nextInterval);
        assert.strictEqual(
            changing.ratePlan.nextGraph,
            graphDeadline,
            "setting the same frequency preserves an active deadline"
        );
        changing.setIntervalMs(10000);
        changing.ratePlan.due(2000, changing.targetIntervalMs);
        assert.deepStrictEqual(
            changing.ratePlan.due(2001, changing.targetIntervalMs).graphNames,
            [],
            "lowering frequency uses the new long interval"
        );
    }
    // Reordering watch cards keeps the same reads, so the session neither restarts nor recalibrates.
    {
        const changing = new ManagedOpenOcdSession({}, {});
        const plan = {
            graphItems: [item("a"), item("b", 2)],
            sidebarItems: [item("c"), item("d")],
            graphIntervalMs: 20
        };
        changing.setSamplingPlan(plan);
        changing._recentDurations = [3, 3, 3, 3];
        const epoch = changing.sampleEpoch;
        const ratePlan = changing.ratePlan;
        changing.setSamplingPlan({
            ...plan,
            graphItems: [...plan.graphItems].reverse(),
            sidebarItems: [...plan.sidebarItems].reverse()
        });
        assert.strictEqual(changing.sampleEpoch, epoch, "reordered consumers keep the sample epoch");
        assert.strictEqual(changing.ratePlan, ratePlan);
        assert.deepStrictEqual(changing._recentDurations, [3, 3, 3, 3]);
        changing.setSamplingPlan({ ...plan, graphItems: [item("b", 2), item("a", 2)] });
        assert.notStrictEqual(changing.sampleEpoch, epoch, "a changed item still restarts sampling");
    }
    const session = new ManagedOpenOcdSession({ intervalMs: 5 }, {});
    session.setSamplingPlan({ sidebarItems: [item("sidebar")], graphIntervalMs: 5 });
    session.setIntervalMs(10000);
    assert.strictEqual(session.targetIntervalMs, 50);
    session._recentDurations = [1, 1, 1, 1];
    session.tcl.socket = { destroyed: false };
    session.stopped = false;
    session.samplingEnabled = true;
    session._readItems = async (items) => read(items);
    await session._sampleTick();
    assert.strictEqual(session.ratePlan.sidebarTicks.length, 1);
    const delivered = [],
        scheduled = [];
    session.handlers.onSample = (samples) => delivered.push(samples);
    session._scheduleNext = (delay) => scheduled.push(delay);
    session.ratePlan.nextSidebar = 0;
    session.ratePlan.latest.clear();
    let finish;
    session._readItems = (items, time) =>
        new Promise((resolve) => {
            finish = () =>
                resolve({ samples: items.map((entry) => ({ name: entry.name, t: time })), ok: items.length });
        });
    const reading = session._sampleTick(true);
    session.setSamplingPlan({ sidebarItems: [item("new")], graphIntervalMs: 10000 });
    finish();
    await reading;
    assert.strictEqual(delivered.length, 0, "plan change invalidates an old in-flight read");
    assert.ok(scheduled.length, "plan replacement keeps the scheduling chain alive");

    await scenario("side reads in the deadline gap leave the waveform phase intact", async () => {
        const { graphHz, sidebar, stats } = await sampleMixedLoad(1000 / 180, 1.5, 1);
        assert.ok(Math.abs(graphHz - 180) < 0.02);
        assert.ok(Math.abs(stats.consumers.sidebarHz - 20) < 0.1);
        assert.strictEqual(stats.missedDeadlines, 0);
        assert.ok(sidebar.length > 190);
    });

    await scenario(
        "heavy merged sidebar probe falls back to separate reads without slowing the 200 Hz waveform clock",
        async () => {
            const { graphHz, sidebar, stats } = await sampleMixedLoad(5, 1.5, 3, 13.5);
            assert.ok(graphHz >= 195, `waveform rate ${graphHz}`);
            assert.strictEqual(stats.effectiveIntervalMs, 5);
            assert.ok(Math.abs(stats.consumers.sidebarHz - 20) < 0.5);
            assert.ok(sidebar.length >= 200);
        }
    );

    scenario("minor sub-millisecond overrun retains the current waveform slot when enough budget remains", () => {
        const plan = new MultiRatePlan({
            graphItems: [item("graph")],
            sidebarItems: [item("sidebar")],
            graphIntervalMs: 5,
            prioritizeGraph: true
        });
        plan.due(1000, 5);
        plan.recordGraphRead(1001.5, 1.5);
        assert.strictEqual(plan.recordSidebarRead(3.8, 1005.3, 5), 0);
        assert.strictEqual(plan.nextGraph, 1005);
        const recovered = plan.due(1005.3, 5);
        assert.deepStrictEqual(recovered.graphNames, ["graph"]);
        assert.strictEqual(recovered.missedGraphSlots, 0);
        assert.strictEqual(plan.nextGraph, 1010);
    });

    await scenario("low-frequency waveform still services sidebar at 20 Hz in the gaps", async () => {
        const { graphHz, stats } = await sampleMixedLoad(200, 1.5, 1.5, 1.8);
        assert.ok(Math.abs(graphHz - 5) < 0.05, `graphHz ${graphHz}`);
        assert.ok(Math.abs(stats.consumers.sidebarHz - 20) < 0.2, `sidebarHz ${stats.consumers.sidebarHz}`);
        assert.strictEqual(stats.missedDeadlines, 0);
    });

    const p = Object.create(loadProvider({}).prototype);
    const archives = [],
        histories = [],
        messages = [],
        sidebar = [];
    p._livePanels = new Map([[1, { watchKey: "graph", latestSamples: new Map(), ready: true }]]);
    p._sampling.cachedConsumerTypes = () => ({
        graphs: new Map([["graph", new Map([["g", "u32"]])]]),
        sidebar: new Map([
            ["g", "u32"],
            ["s", "u32"]
        ])
    });
    p._sampling.compositeMap = () => new Map();
    p._historyFeed.configure = () => {};
    p._liveWatchService = new LiveWatchService({ decodeValue: () => 42, decodeValueText: () => "42" });
    p._debugSamplingScope = (key) => key;
    p._samplingArchive = { append: (...args) => archives.push(args) };
    p._chartHistory = {
        request: (...args) => {
            histories.push(args);
            return Promise.resolve();
        }
    };
    p._latestSidebarSamples = new Map();
    p._sampling._postWebviewBatch = (_entry, samples) => messages.push(samples);
    p._sampling._postSidebarBatch = (samples) => sidebar.push(samples);
    const raw = ["g", "s"].map((name) => ({ name, bytes: Buffer.alloc(4), t: 100 }));
    p._sampling.handleRawSamples(raw, 120, { graphNames: [], sidebarNames: ["g", "s"] });
    assert.strictEqual(histories.length, 0);
    assert.strictEqual(archives[0][0].length, 0);
    assert.strictEqual(sidebar[0][0].t, 100, "cached acquisition timestamps survive delivery");
    p._sampling.handleRawSamples(raw, 200, { graphNames: ["g"], sidebarNames: [] });
    assert.strictEqual(histories.length, 0, "history ticks wait for the short host batch");
    await p._historyFeed.flushPending();
    assert.strictEqual(histories.length, 1);
    assert.deepStrictEqual(
        archives[1][0].map((entry) => entry.name),
        ["g [u32]"]
    );
    assert.strictEqual(messages[0].length, 1);
    const entry = p._livePanels.get(1);
    entry.historyClearedAt = 100;
    p._sampling.handleRawSamples(raw, 300, { graphNames: ["g"], sidebarNames: [] });
    assert.strictEqual(
        histories.length,
        1,
        "late delivery acquired before clear cannot enter the new archive generation"
    );
    p._sampling.handleRawSamples([{ ...raw[0], t: 101 }], 300, { graphNames: ["g"], sidebarNames: [] });
    await p._historyFeed.flushPending();
    assert.strictEqual(histories.length, 2, "new acquisitions resume in the cleared panel");
    console.log("Layered consumer scheduling, timestamp and archive isolation tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
