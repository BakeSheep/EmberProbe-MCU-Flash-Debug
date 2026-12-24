"use strict";
const os = require("os");
const { parentPort, workerData, isMainThread, Worker } = require("worker_threads");
const { WINDOW_MS } = require("./services/chartHistoryStore");
const { ArchiveChartHistoryStore } = require("./services/archiveChartHistoryStore");
const { readArchive } = require("./services/samplingArchiveFormat");
const { serializeError, deserializeError } = require("./services/errorEnvelope");
const { encodeViewport, encodeFft } = require("./webview/liveWatch/chartTransport");

const {
    normalizeFftOptions,
    validateFftRange,
    computeSeriesFft,
    packChannelForTransfer,
    fftReadLimit,
    LIVE_HOLD_MS,
    MIN_FFT_SAMPLES,
    MAX_FFT_SERIES
} = require("./webview/liveWatch/fftEngine");

const FFT_OFFLOAD_THRESHOLD = 16384;
const FFT_POOL_IDLE_MS = 30000;
const FFT_MAX_WORKERS = Math.max(
    1,
    Math.min(4, (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length) - 1)
);

function shouldOffloadFft(channel, opts) {
    return !!(channel.times && Math.max(channel.times.length, Number(opts.fftSize) || 0) >= FFT_OFFLOAD_THRESHOLD);
}

// The history thread must stay available for appends and viewport reads during
// long transforms. Lazily reuse a bounded compute pool (up to 4 threads),
// sending only private raw copies and reaping idle threads automatically.
function createSpectrumProcessor() {
    const slots = [];
    let nextId = 0;
    let disposed = false;

    function clearIdle(slot) {
        if (slot.idleTimer) {
            clearTimeout(slot.idleTimer);
            slot.idleTimer = null;
        }
    }

    function dropSlot(slot, error) {
        const index = slots.indexOf(slot);
        if (index >= 0) slots.splice(index, 1);
        clearIdle(slot);
        const worker = slot.worker;
        slot.worker = null;
        for (const task of slot.pending.values()) task.reject(error);
        slot.pending.clear();
        if (worker) void worker.terminate();
    }

    function armIdle(slot) {
        clearIdle(slot);
        if (disposed || !slot.worker || slot.pending.size) return;
        slot.idleTimer = setTimeout(() => {
            if (!slot.pending.size) dropSlot(slot, new Error("FFT worker idle"));
        }, FFT_POOL_IDLE_MS);
        slot.idleTimer.unref?.();
    }

    function spawnSlot() {
        const worker = new Worker(__filename, { workerData: { fftOnly: true } });
        const slot = { worker, pending: new Map(), idleTimer: null };
        slots.push(slot);
        worker.on("message", ({ id, result, error }) => {
            if (slot.worker !== worker) return;
            const task = slot.pending.get(id);
            if (!task) return;
            slot.pending.delete(id);
            armIdle(slot);
            if (error) task.reject(deserializeError(error));
            else task.resolve(result);
        });
        worker.on("error", (error) => {
            if (slot.worker === worker) dropSlot(slot, error);
        });
        worker.on("exit", (code) => {
            if (slot.worker === worker) dropSlot(slot, new Error("FFT worker exited (" + code + ")"));
        });
        return slot;
    }

    function pickSlot() {
        let best = null;
        for (const slot of slots) {
            if (!slot.pending.size) return slot;
            if (!best || slot.pending.size < best.pending.size) best = slot;
        }
        if (slots.length < FFT_MAX_WORKERS) return spawnSlot();
        return best;
    }

    function prepareTransfer(channel) {
        let prepared = channel;
        if (prepared.sharedView) {
            prepared = {
                ...prepared,
                times: new Float64Array(prepared.times),
                values: new Float64Array(prepared.values),
                present: prepared.present ? new Uint8Array(prepared.present) : null,
                gaps: prepared.gaps ? new Uint32Array(prepared.gaps) : new Uint32Array(0),
                sharedView: false
            };
        }
        // Avoid structured-cloning thousands of decimal text tuples across threads.
        if (prepared.texts?.length > 128) {
            prepared = packChannelForTransfer(prepared);
        }
        const transfer = [prepared.times.buffer, prepared.values.buffer];
        if (prepared.exactValues) transfer.push(prepared.exactValues.buffer);
        if (prepared.present) transfer.push(prepared.present.buffer);
        if (prepared.gaps?.byteLength) transfer.push(prepared.gaps.buffer);
        return { channel: prepared, transfer };
    }

    function compute(channel, opts) {
        if (!shouldOffloadFft(channel, opts)) return computeSeriesFft(channel, opts);
        if (disposed) return Promise.reject(new Error("History closed"));
        const slot = pickSlot();
        clearIdle(slot);
        const id = ++nextId;
        const { channel: payload, transfer } = prepareTransfer(channel);
        return new Promise((resolve, reject) => {
            slot.pending.set(id, { resolve, reject });
            try {
                slot.worker.postMessage({ id, channel: payload, opts }, transfer);
            } catch (error) {
                slot.pending.delete(id);
                armIdle(slot);
                reject(error);
            }
        });
    }

    return {
        compute,
        shouldOffload: shouldOffloadFft,
        maxConcurrency: FFT_MAX_WORKERS,
        dispose: () => {
            disposed = true;
            const error = new Error("History closed");
            for (const slot of slots.slice()) dropSlot(slot, error);
        }
    };
}

function runSpectrumProcessor(port) {
    port.on("message", ({ id, channel, opts }) => {
        try {
            const result = computeSeriesFft(channel, opts);
            const transfer = "magnitudes" in result ? [result.magnitudes.buffer] : [];
            port.postMessage({ id, result }, transfer);
        } catch (error) {
            port.postMessage({ id, error: serializeError(error) });
        }
    });
}

async function fft(store, processor, scope, names, range, options = {}, snapshotId) {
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
    const readPoints = fftReadLimit(opts);
    const mayOffload = Math.max(readPoints, Number(opts.fftSize) || 0) >= FFT_OFFLOAD_THRESHOLD;
    const budget = { bytes: 0, limitedNames: new Set() };
    const read = (channels, maxPoints, allowSharedView = false) =>
        store.archiveRawRange(
            scope,
            channels,
            range,
            { maxPoints, omitFullPresent: true, allowSharedView },
            snapshotId,
            budget
        );
    const raw = await read(selected, readPoints, !mayOffload);
    function check() {
        if (store.epochs.get(scope) !== epoch || (snapshotId && store.snapshots.get(snapshotId) !== state))
            throw Object.assign(new Error("History changed during FFT"), { code: "CHART_HISTORY_RESTORE_CANCELLED" });
    }
    check();
    const byName = new Map(raw.series.map((channel) => [channel.name, channel]));
    const jobs = [];
    for (const name of selected) {
        const item = state.series.get(name)?.item;
        if (!item) continue;
        const channel = byName.get(name);
        const limited = budget.limitedNames.has(name);
        // Suppress only intentional lookback limits, never an I/O or resampling limit.
        const shortRead = readPoints < opts.maxPoints && channel?.truncated && !limited;
        // Decide before offload transfers the buffers. A longer read can only add
        // an earlier run or complete a short run cut at the left edge.
        const times = channel?.times;
        const expired =
            opts.live &&
            times?.length >= MIN_FFT_SAMPLES &&
            times[MIN_FFT_SAMPLES - 1] < times[times.length - 1] - LIVE_HOLD_MS;
        jobs.push({
            name,
            shortRead,
            canRetry: !opts.autoSizes && !expired,
            channel: shortRead ? { ...channel, truncated: false } : (channel ?? { name, item, truncated: limited })
        });
    }

    const series = await computeAll(jobs);
    // Recover broken fixed-size tails together, preserving channel order and the
    // original request budget. Moving windows must not revive stale segments.
    const retry = [];
    for (let i = 0; i < jobs.length; i++) {
        if (!jobs[i].shortRead || series[i].status !== "insufficientSamples") continue;
        series[i].truncated = true;
        if (jobs[i].canRetry) retry.push(i);
    }
    if (retry.length) {
        const full = await read(
            retry.map((i) => jobs[i].name),
            opts.maxPoints
        );
        check();
        const fallback = await computeAll(full.series.map((channel) => ({ channel })));
        const recovered = new Map(fallback.map((result) => [result.name, result]));
        for (const i of retry) {
            const result = recovered.get(jobs[i].name);
            if (result?.status === "ok") series[i] = result;
        }
    }
    check();
    return { ...raw, series, ...limits };

    async function runJob({ channel }) {
        check();
        const result = await processor.compute(channel, opts);
        check();
        return result;
    }

    async function computeAll(jobs) {
        const anyOffload = jobs.some((job) => job.channel && processor.shouldOffload(job.channel, opts));
        let series;
        if (!anyOffload || jobs.length <= 1 || processor.maxConcurrency <= 1) {
            series = [];
            for (const job of jobs) {
                if (series.length) await new Promise((resolve) => setImmediate(resolve));
                series.push(await runJob(job));
            }
        } else {
            series = new Array(jobs.length);
            const concurrency = Math.min(jobs.length, processor.maxConcurrency);
            let cursor = 0;
            let failed = null;
            async function workerLoop() {
                while (!failed) {
                    const index = cursor++;
                    if (index >= jobs.length) return;
                    try {
                        series[index] = await runJob(jobs[index]);
                    } catch (error) {
                        if (!failed) failed = error;
                        return;
                    }
                }
            }
            await Promise.all(Array.from({ length: concurrency }, workerLoop));
            if (failed) throw failed;
            check();
        }
        return series;
    }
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
    const processor = createSpectrumProcessor();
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
            if (method === "fft") result = await fft(store, processor, ...args);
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
        processor.dispose();
        for (const timer of timers.values()) clearTimeout(timer);
    });
}
if (!isMainThread && require.main === module) {
    if (workerData?.fftOnly) runSpectrumProcessor(parentPort);
    else run(parentPort, workerData);
}
module.exports = { run, restoreHistory };
