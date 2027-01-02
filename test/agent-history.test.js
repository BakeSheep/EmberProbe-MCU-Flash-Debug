"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { scenario } = require("./helpers/scenario");
const { SamplingArchive } = require("../src/services/samplingArchive");
const { ChartHistoryService } = require("../src/services/chartHistoryService");
const { AgentOperations } = require("../src/services/agentOperations");
const { createAgentRoutes } = require("../src/services/agentRoutes");

(async () => {
    await scenario("Repeated extrema and signed zeros survive online summaries", () => {
        const { newSummary, addValue } = require("../src/services/agentHistory");
        for (const [values, min, max] of [
            [[5, 5, 3], 3, 5],
            [[-5, -5], -5, -5],
            [["-0", 0], -0, 0]
        ]) {
            const summary = newSummary();
            for (const value of values) addValue(summary, value);
            assert.equal(summary.max, max);
            assert.equal(summary.min, min);
        }
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-history-"));
    const archive = new SamplingArchive({ rootDir: path.join(dir, "history") });
    const worker = new ChartHistoryService();
    const entry = { watchKey: "chart", ready: true, panelId: 1 };
    const host = {
        _focusedLivePanel: () => entry,
        _livePanels: new Map([[1, entry]]),
        _samplingArchive: archive,
        _chartHistory: worker,
        _debugSamplingScope: (key) => key,
        _sampling: { start: () => assert.fail(), stop: () => assert.fail() }
    };
    const vscode = { workspace: { workspaceFolders: [{ uri: { fsPath: dir } }], isTrusted: true } };
    host._agentOps = new AgentOperations(host, { vscode, clock: { now: () => 10000 } });
    const routes = createAgentRoutes(host);
    const query = routes["chart.history.query"];
    try {
        await scenario("History clear never infers a ready chart", async () => {
            for (const args of [{}, { background: true }, { panelId: 1, background: true }, { panelId: 0 }])
                await assert.rejects(routes["chart.history.clear"](args), { code: "INVALID_PARAMS" });
        });
        await scenario("Pin the first page to both pending batches, excluding later appends", async () => {
            const a = new SamplingArchive({ rootDir: path.join(dir, "pending") });
            const started = Promise.withResolvers(),
                release = Promise.withResolvers();
            try {
                await a.ready;
                a.handle = await fs.promises.open(a.dataPath, "a+");
                const write = a.handle.write.bind(a.handle);
                a.handle.write = async (...args) => {
                    started.resolve();
                    await release.promise;
                    return write(...args);
                };
                const append = (offset) =>
                    a.appendFrames(
                        Array.from({ length: 16000 }, (_, i) => ({
                            timestampMs: 1000,
                            samples: [{ name: "x", value: offset + i }]
                        }))
                    );
                append(0);
                await started.promise;
                append(16000);
                const read = () =>
                    a.readHistory("", { variables: ["x"], summaryOnly: true }, 1000, (q) =>
                        worker.request("agentHistory", [q])
                    );
                const pending = read();
                a.append([{ name: "x", value: 32000 }], 1000);
                release.resolve();
                const page = await pending;
                assert.equal(page.rows, 32000);
                assert.equal(page.summary[0].last, 31999);
                assert.equal(page.historyTruncated, false);
                assert.equal((await read()).rows, 32001);
            } finally {
                release.resolve();
                await a.dispose();
            }
        });
        await scenario("FFT returns peak metadata without transferring spectra or touching sampling", async () => {
            host._historyFeed = { flushAppend: () => {} };
            await worker.request("configure", ["chart", [{ name: "sine", type: "f32" }]]);
            await worker.request("append", [
                "chart",
                Array.from({ length: 1024 }, (_, t) => ({ name: "sine", t, value: Math.sin((2 * Math.PI * t) / 32) })),
                1023
            ]);
            const result = await routes["chart.fft"]({ variables: ["sine"], from: 0, to: 1023 });
            assert.equal(result.series[0].status, "ok");
            assert.ok(Math.abs(result.series[0].peaks[0].freqHz - 31.25) < 1);
            assert.ok(JSON.stringify(result).length < 1024);
        });
        await scenario(
            "Sidebar display alone is not history. Archive-only consumers keep recorded samples after stop",
            async () => {
                const { CACHE_KEYS } = require("../src/cacheKeys");
                const { deliverRawSamples } = require("../src/services/batchedFrameDelivery");
                const { LiveWatchController } = require("../src/services/liveWatchController");
                host._focusedLivePanel = () => null;
                host._livePanels.clear();
                host._historyFeed.archiveStatus = (e) => archive.status(e.watchKey);
                host._liveWatchService = {
                    decodeConsumerSamples: (rows) => ({ scalarSamples: rows, compositeSamples: [] })
                };
                const key = CACHE_KEYS.watchList;
                const displayed = [];
                const controller = Object.assign(host._sampling, {
                    running: true,
                    intent: true,
                    host,
                    nativeElfMatches: () => true,
                    chartConsumers: LiveWatchController.prototype.chartConsumers,
                    cachedConsumerTypes: () => ({ graphs: new Map([[key, [["n", "u32"]]]]) }),
                    compositeMap: () => new Map(),
                    _postSidebarBatch: (rows) => displayed.push(rows[0].value)
                });
                const tick = (value, graphNames) =>
                    deliverRawSamples(controller, [{ name: "n", value }], 1000 + value, {
                        graphNames,
                        sidebarNames: ["n"]
                    });
                tick(1, []);
                const status = async () => (await routes["workspace.status"]({ sections: ["charts"] })).charts.history;
                assert.equal((await status()).hasHistory, false);
                await assert.rejects(query({ variables: ["n"] }), { code: "HISTORY_NOT_RECORDED" });
                controller.agentChart = {
                    watchKey: key,
                    archiveOnly: true,
                    historySignature: "ready",
                    historyScope: key
                };
                tick(2, ["n"]);
                assert.equal((await status()).hasHistory, true);
                controller.agentChart = null;
                tick(3, []);
                assert.deepEqual(displayed, [1, 2, 3]);
                assert.equal((await query({ variables: ["n"], to: 999 })).rows, 0);
                assert.deepEqual(
                    (await query({ variables: ["n"], from: "1970-01-01T01:00:01.002+01:00", to: 1002 })).points,
                    [[1002, 2]]
                );
                assert.equal(controller.running, true);
                host._focusedLivePanel = () => entry;
                host._livePanels.set(1, entry);
            }
        );
        const samples = (value) => [
            { name: "n [u32]", value },
            { name: "z [i32]", value: -value }
        ];
        archive.appendFrames(
            Array.from({ length: 8000 }, (_, i) => ({ timestampMs: 1000 + i, samples: samples(i) })),
            "chart"
        );
        archive.append(samples(888), 8999, "other");
        await scenario(
            "Filter by absolute or relative time on the existing archive and project only selected cells",
            async () => {
                const r = await query({ variables: ["z"], lastSeconds: 2, summaryOnly: true });
                assert.equal(r.points, undefined);
                assert.equal(r.rows, 1000);
                assert.deepEqual(r.summary, [
                    {
                        count: 1000,
                        min: -7999,
                        max: -7000,
                        mean: r.summary[0].mean,
                        last: -7999,
                        missing: 0,
                        nonNumeric: 0
                    }
                ]);
                assert.ok(Math.abs(r.summary[0].mean + 7499.5) < 1e-7);
                const page = await query({ variables: ["z", "n [u32]"], from: 8998, to: 8999 });
                assert.deepEqual(page.points, [
                    [8998, -7998, 7998],
                    [8999, -7999, 7999]
                ]);
                assert.equal((await query({ variables: ["z"], from: 9900 })).rows, 0);
                for (const p of [
                    { variables: ["n"], lastSeconds: 1, from: 1 },
                    { variables: [] },
                    { variables: ["z"], maxPoints: 0 },
                    { variables: ["z"], from: "1970-01-01T00:00:01" },
                    { variables: ["z"], from: "bad" }
                ])
                    await assert.rejects(query(p), { code: "INVALID_PARAMS" });
                await assert.rejects(query({ variables: ["other"] }), { code: "CSV_SERIES_NOT_FOUND" });
            }
        );
        await scenario("Cancel one Worker query while a concurrent reader keeps its own selection", async () => {
            let removed = false;
            const cancelled = query(
                { variables: ["n"], summaryOnly: true },
                {
                    onAbort(fn) {
                        fn();
                        return () => {
                            removed = true;
                        };
                    }
                }
            );
            const [_, first] = await Promise.all([
                assert.rejects(cancelled, { code: "HISTORY_CANCELLED" }),
                query({ variables: ["z"], maxPoints: 1, from: 1001 })
            ]);
            assert.equal(removed, true);
            assert.deepEqual(first.points, [[1001, -1]]);
            assert.deepEqual((await query({ cursor: first.nextCursor, maxPoints: 1 })).points, [[1002, -2]]);
        });
        await scenario("Keep the byte cutoff through appends, equal timestamps and chunk boundaries", async () => {
            archive.append(samples(8000), 8999, "chart");
            let page = await query({ variables: ["n"], maxPoints: 500 });
            archive.append(samples(8001), 8999, "chart");
            await archive.flush();
            const rows = [];
            while (true) {
                rows.push(...page.points.map((row) => row[1]));
                if (!page.nextCursor) break;
                page = await query({ cursor: page.nextCursor, maxPoints: 700 });
            }
            assert.deepEqual(
                rows,
                Array.from({ length: 8001 }, (_, i) => i)
            );
            assert.equal((await query({ variables: ["n"], summaryOnly: true })).rows, 8002);
        });
        await scenario("Publish a bounded export locally and reject paths outside the workspace", async () => {
            const csv = routes["variables.exportCsv"];
            const result = await csv({ outputPath: "sub/out.csv", variables: ["n"] });
            assert.equal(result.csv, undefined);
            assert.equal(fs.statSync(result.output).size, result.bytes);
            assert.equal(result.rowCount, 8002);
            assert.equal((await csv({ boundedInline: true })).csvOmitted, true);
            await assert.rejects(csv({ outputPath: "../out.csv" }), { code: "PATH_OUTSIDE_WORKSPACE" });
            await assert.rejects(csv({ outputPath: "secret.json" }), { code: "EXPORT_PATH_INVALID" });
        });
        await scenario("Reject stale CSV reads before returning data or replacing a file", async () => {
            const destination = path.join(dir, "keep.csv");
            fs.writeFileSync(destination, "original");
            Object.assign(host, {
                _configurationStore: { snapshot: () => ({ mcu: "a.cfg" }) },
                _configurationSnapshot: async () => ({ mcu: "a.cfg" }),
                _connectedProbes: { selection: () => ({ get: () => null }) },
                _backendRouter: { generation: 1 },
                _debugBridge: {},
                _commandContext: () => ({}),
                _debugControlService: { status: () => ({}) },
                _rtt: { status: () => ({}) },
                _rtosViewService: { status: () => ({}) },
                _probeCoordinator: { snapshot: () => ({}) },
                _agentPermissions: { isAllowed: () => false }
            });
            host._sampling.status = () => ({});
            // Unrelated backend generation changes do not invalidate historical archive exports.
            const read = routes["variables.exportCsv"]({ boundedInline: true });
            host._backendRouter.generation++;
            assert.equal((await read).csvOmitted, true);

            const publish = archive.exportCsv.bind(archive);
            archive.exportCsv = (request) =>
                publish({
                    ...request,
                    beforePublish(rows) {
                        entry.historyRevision = (entry.historyRevision || 0) + 1;
                        request.beforePublish(rows);
                    }
                });
            try {
                await assert.rejects(routes["variables.exportCsv"]({ outputPath: "keep.csv" }), {
                    code: "CSV_EXPORT_CANCELLED"
                });
                assert.equal(fs.readFileSync(destination, "utf8"), "original");
            } finally {
                delete archive.exportCsv;
            }
            const pending = routes["variables.exportCsv"]({ boundedInline: true });
            entry.historyRevision = (entry.historyRevision || 0) + 1;
            await assert.rejects(pending, { code: "HISTORY_CURSOR_STALE" });
        });
        await scenario("Read an archive-only capture without a panel and invalidate a cursor on clear", async () => {
            host._focusedLivePanel = () => null;
            host._sampling.agentChart = { watchKey: "chart", archiveOnly: true };
            const first = await query({ variables: ["n"], maxPoints: 1 });
            assert.ok(first.nextCursor);
            await assert.rejects(query({ cursor: first.nextCursor, summaryOnly: true }), { code: "INVALID_PARAMS" });
            host._sampling.agentChart = null;
            host._livePanels.clear();
            host._debugSamplingScope = () => "chart";
            host._historyFeed.itemsByScope = new Map([["chart", [{ name: "n", type: "u32" }]]]);
            const fft = await routes["chart.fft"]({ variables: ["n"], from: 1000, to: 8999 });
            assert.equal(fft.series[0].status, "ok");
            assert.equal((await query({ variables: ["n"], summaryOnly: true })).rows, 8002);
            host._sampling.agentChart = { watchKey: "chart", archiveOnly: true };
            archive.clear("chart");
            await assert.rejects(query({ cursor: first.nextCursor }), { code: "HISTORY_CURSOR_STALE" });
        });

        await scenario(
            "Cursor preserves maxPoints, FFT exposes DC + validates series, and clear works headless",
            async () => {
                host._focusedLivePanel = () => null;
                host._livePanels.clear();
                host._debugSamplingScope = () => "dc_scope";
                const items = [
                    { name: "dc_4hz", type: "f32" },
                    { name: "big_u64", type: "u64" }
                ];
                host._historyFeed.itemsByScope = new Map([["dc_scope", items]]);
                host._historyFeed.clear = async (entry) => {
                    archive.clear(host._debugSamplingScope(entry.watchKey));
                    return (entry.historyRevision = (entry.historyRevision || 0) + 1);
                };
                host._sampling.agentChart = { watchKey: "dc_scope", archiveOnly: true, historyItems: items };
                for (let i = 0; i < 128; i++) {
                    const t = 20000 + i * 8; // 125 Hz
                    const v = 2.0 + Math.sin((2 * Math.PI * 4 * i) / 125);
                    archive.append(
                        [
                            { name: "dc_4hz [f32]", value: v, valueText: String(v) },
                            {
                                name: "big_u64 [u64]",
                                value: Number(9007199254740993n + BigInt(i)),
                                valueText: String(9007199254740993n + BigInt(i))
                            }
                        ],
                        t,
                        "dc_scope"
                    );
                }
                archive.append(
                    [{ name: "dc_4hz [f32]", value: null, valueText: "<unavailable: bad>" }],
                    21024,
                    "dc_scope"
                );
                await archive.flush();

                // Cursor preserves maxPoints = 5 across continuation without passing maxPoints again.
                const p1 = await query({ variables: ["dc_4hz"], from: 20000, to: 21050, maxPoints: 5 });
                assert.equal(p1.points.length, 5);
                assert.ok(p1.nextCursor);
                const p2 = await query({ cursor: p1.nextCursor });
                assert.equal(p2.points.length, 5, "continuation keeps original maxPoints instead of reverting to 200");

                // Large u64 summary is numeric (not nonNumeric) and <unavailable> is missing (not nonNumeric).
                const sum = await query({
                    variables: ["dc_4hz", "big_u64"],
                    from: 20000,
                    to: 21050,
                    summaryOnly: true
                });
                assert.equal(sum.summary[0].nonNumeric, 0, "<unavailable> must not be counted as nonNumeric");
                assert.equal(sum.summary[1].nonNumeric, 0, "u64 > 2^53 must not be counted as nonNumeric");
                assert.equal(sum.summary[1].min, "9007199254740993");

                // Fallback scanHistory works even when chartHistory worker is marked failed.
                const prevFailed = worker.failed;
                worker.failed = true;
                try {
                    const fallbackSum = await query({
                        variables: ["dc_4hz"],
                        from: 20000,
                        to: 21050,
                        summaryOnly: true
                    });
                    assert.equal(fallbackSum.summary[0].count, 128);
                } finally {
                    worker.failed = prevFailed;
                }

                // FFT accepts "name [type]", exposes dc + dcMagnitude on removeDc: false, rejects unknown series,
                // and runs concurrently without cancelling itself.
                const [fftA, fftB] = await Promise.all([
                    routes["chart.fft"]({ variables: ["dc_4hz [f32]"], from: 20000, to: 21050, removeDc: false }),
                    routes["chart.fft"]({ variables: ["dc_4hz"], from: 20000, to: 21050, removeDc: true })
                ]);
                assert.equal(fftA.series[0].status, "ok");
                assert.ok(Math.abs(fftA.series[0].dc - 2.0) < 0.05);
                assert.ok(Math.abs(fftA.series[0].dcMagnitude - 2.0) < 0.05);
                assert.equal(fftA.series[0].removeDc, false);
                assert.ok(Math.abs(fftB.series[0].dc - 2.0) < 0.05);
                assert.equal(fftB.series[0].dcMagnitude, undefined);
                await assert.rejects(routes["chart.fft"]({ variables: ["no_such_var"], from: 20000, to: 21050 }), {
                    code: "CSV_SERIES_NOT_FOUND"
                });

                await assert.rejects(routes["chart.history.clear"]({}), { code: "INVALID_PARAMS" });
                await assert.rejects(routes["chart.history.clear"]({ background: true, panelId: 1 }), {
                    code: "INVALID_PARAMS"
                });
                host._sampling.agentChart = null;
                host._livePanels.set(1, { panelId: 1, ready: false });
                await assert.rejects(query({ panelId: 1, variables: ["dc_4hz"] }), {
                    code: "LIVE_PANEL_NOT_OPEN",
                    details: { panelId: 1, backgroundHistoryAvailable: true, omitPanelId: true }
                });
                assert.ok(archive.status("dc_scope").rows > 0);
                await assert.rejects(
                    routes["chart.history.clear"]({ panelId: 1 }),
                    (err) =>
                        err.code === "LIVE_PANEL_NOT_OPEN" &&
                        err.details.backgroundHistoryAvailable === true &&
                        err.details.background === true &&
                        !err.details.omitPanelId &&
                        /background=true/.test(err.message)
                );
                const cleared = await routes["chart.history.clear"]({ background: true });
                assert.equal(cleared.omitPanelId, true);
                assert.equal(archive.status("dc_scope").rows, 0);
            }
        );
    } finally {
        await worker.dispose();
        await archive.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
