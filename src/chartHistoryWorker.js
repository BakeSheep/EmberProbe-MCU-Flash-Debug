"use strict";
const { parentPort, workerData, isMainThread } = require("worker_threads");
const { WINDOW_MS } = require("./services/chartHistoryStore");
const { ArchiveChartHistoryStore } = require("./services/archiveChartHistoryStore");
const { readArchive } = require("./services/samplingArchiveFormat");
const { serializeError } = require("./services/errorEnvelope");
const { encodeViewport, encodeFft } = require("./webview/liveWatch/chartTransport");

const {
    normalizeFftOptions,
    validateFftRange,
    computeSeriesFft,
    MAX_FFT_SERIES
} = require("./webview/liveWatch/fftEngine");

async function fft(store, scope, names, range, options = {}, snapshotId) {
    const opts = normalizeFftOptions(options);
    validateFftRange(range, opts.sourceMode);
    const unique = [...new Set(names)];
    const selected = unique.slice(0, MAX_FFT_SERIES);
    const droppedSeriesCount = unique.length - selected.length;
    const limits = { seriesLimitReached: droppedSeriesCount > 0, droppedSeriesCount };
    if (range == null) {
        const status = store.status(scope, snapshotId);
        if (!status.bounds) return { ...status, series: [], ...limits };
        range = status.bounds;
    }
    const epoch = store.epochs.get(scope);
    const state = store._source(scope, snapshotId);
    const raw = await store.archiveRawRange(scope, selected, range, { maxPoints: opts.maxPoints }, snapshotId);
    const byName = new Map(raw.series.map((channel) => [channel.name, channel]));
    const series = [];
    for (const name of selected) {
        if (series.length) await new Promise((resolve) => setImmediate(resolve));
        if (store.epochs.get(scope) !== epoch || (snapshotId && store.snapshots.get(snapshotId) !== state))
            throw Object.assign(new Error("History changed during FFT"), { code: "CHART_HISTORY_RESTORE_CANCELLED" });
        const item = state.series.get(name)?.item;
        if (item) series.push(computeSeriesFft(byName.get(name) ?? { name, item }, opts));
    }
    return { ...raw, series, ...limits };
}

async function restoreHistory(store, request) {
    if (!request.cutoff || !Number.isFinite(request.lastTimestampMs)) return store.status(request.scope);
    const state = store._scope(request.scope);
    const selected = request.names && new Set(request.names);
    store.latestTick = Math.max(store.latestTick, request.lastTimestampMs);
    for (const series of state.series.values()) if (series.viewed) series.lastViewportUse = store.latestTick;
    if (selected && !request.fromOffset) {
        // Replace only newly plotted, evicted channels; frozen/export references remain intact.
        for (const name of selected) {
            const series = state.series.get(name);
            if (!series) continue;
            const viewed = !!series.viewed;
            store._release(series, true);
            series.parts = [];
            series.count = 0;
            series.discontinuous = false;
            series.evicted = false;
            series.trimmed = false;
            store._viewed(series, viewed);
        }
        state.revision++;
    }
    const names = new Map(
        [...state.series]
            .filter(([name]) => !selected || selected.has(name))
            .map(([name, s]) => [`${name} [${s.item.type}]`, name])
    );
    let expectedRevision = state.revision;
    if ((request.fromOffset || 0) >= request.cutoff) return store.status(request.scope);
    const checkUnchanged = () => {
        if (store.scopes.get(request.scope) !== state || state.revision !== expectedRevision)
            throw Object.assign(new Error("History changed while restoring"), {
                code: "CHART_HISTORY_RESTORE_CANCELLED"
            });
    };
    const records = readArchive(request.dataPath, {
        start: request.fromOffset ?? request.startOffset ?? 0,
        end: request.cutoff,
        dictionary: request.dictionary
    });
    try {
        for await (const record of records) {
            checkUnchanged();
            if (
                record.scope !== request.scope ||
                (record.generation || 0) !== request.generation ||
                !Number.isFinite(record.t) ||
                record.t < request.lastTimestampMs - WINDOW_MS
            )
                continue;
            const samples = Object.entries(record.v || {})
                .filter(([key]) => {
                    const name = names.get(key),
                        series = store._scope(request.scope).series.get(name);
                    return (
                        series &&
                        record.t >= (series.item.historyFromMs ?? -Infinity) &&
                        (!record.identities?.[key] || record.identities[key] === series.identity)
                    );
                })
                .map(([key, text]) => ({
                    name: names.get(key),
                    t: record.t,
                    value: text === null ? null : Number(text),
                    valueText: text
                }));
            store.append(request.scope, samples, record.t);
            expectedRevision = state.revision;
        }
        // A clear/configure handled while awaiting end-of-file discarded what was restored.
        checkUnchanged();
    } finally {
        await records.return(undefined);
    }
    return store.status(request.scope);
}

function run(port, options = {}) {
    const store = new ArchiveChartHistoryStore(options);
    const timers = new Map();
    const update = (scope) => {
        if (timers.has(scope)) return;
        timers.set(
            scope,
            setTimeout(() => {
                timers.delete(scope);
                port.postMessage({ event: "updated", scope, ...store.status(scope) });
            }, 30)
        );
    };
    async function handle({ id, method, args = [] }) {
        try {
            let result;
            if (method === "fft") result = await fft(store, ...args);
            else if (method === "restore") {
                if (store.previousArchivePath && args[0].dataPath === store.previousArchivePath)
                    throw Object.assign(new Error("Archive was compacted while restoring history"), {
                        code: "CHART_HISTORY_RESTORE_CANCELLED"
                    });
                result = await restoreHistory(store, args[0]);
            } else if (
                [
                    "configure",
                    "append",
                    "markLimited",
                    "markGap",
                    "status",
                    "viewport",
                    "touchViewport",
                    "freeze",
                    "resume",
                    "release",
                    "archiveProgress",
                    "compactArchive",
                    "clear",
                    "remove",
                    "setBudget"
                ].includes(method)
            ) {
                const operation =
                    method === "viewport" ? "archiveViewport" : method === "freeze" ? "freezeArchive" : method;
                result = await store[operation](...args);
                if (method === "configure") {
                    await store.resolveBounds(args[0]);
                    result = store.status(args[0]);
                }
                if (["markLimited", "configure", "clear"].includes(method)) update(args[0]);
                // An append can evict live blocks belonging to another panel under the shared budget.
                if (["append", "setBudget", "archiveProgress"].includes(method))
                    for (const scope of store.scopes.keys()) update(scope);
                if (method === "remove" && timers.has(args[0])) {
                    clearTimeout(timers.get(args[0]));
                    timers.delete(args[0]);
                }
            } else throw new Error("Unknown history operation");
            if (id) {
                if (method === "viewport" || method === "fft") {
                    const { message, transfer } = method === "fft" ? encodeFft(result) : encodeViewport(result);
                    port.postMessage({ id, result: message }, transfer);
                } else port.postMessage({ id, result });
            }
        } catch (error) {
            port.postMessage(
                id ? { id, error: serializeError(error) } : { event: "error", error: serializeError(error) }
            );
        }
    }
    // Cutovers wait for old reads, and keep new reads/snapshots off the archive until offsets have been rebased.
    const active = new Set();
    let compaction;
    port.on("message", (request) => {
        if (request.method === "compactArchive") {
            const task = Promise.all([...active]).then(() => handle(request));
            compaction = task;
            active.add(task);
            void task.finally(() => {
                active.delete(task);
                if (compaction === task) compaction = null;
            });
        } else {
            const task = compaction ? compaction.then(() => handle(request)) : handle(request);
            active.add(task);
            void task.finally(() => active.delete(task));
        }
    });
    port.on("close", () => {
        for (const timer of timers.values()) clearTimeout(timer);
    });
}
if (!isMainThread && require.main === module) run(parentPort, workerData);
module.exports = { run, restoreHistory };
