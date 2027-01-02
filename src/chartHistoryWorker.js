"use strict";
const os = require("os");
const path = require("path");
const { parentPort, workerData, isMainThread, Worker } = require("worker_threads");
const { WINDOW_MS } = require("./services/chartHistoryStore");
const { ArchiveChartHistoryStore } = require("./services/archiveChartHistoryStore");
const { readArchive } = require("./services/samplingArchiveFormat");
const { serializeError, deserializeError } = require("./services/errorEnvelope");
const { encodeViewport, encodeFft } = require("./webview/liveWatch/chartTransport");

const {
    normalizeFftOptions,
    validateFftRange,
    createFftBatch,
    packChannelForTransfer,
    fftReadLimit,
    AUTO_MAX_SIZE,
    LIVE_HOLD_MS,
    MIN_FFT_SAMPLES,
    MAX_FFT_SERIES
} = require("./webview/liveWatch/fftEngine");

const FFT_OFFLOAD_WORKLOAD = 32768;
const FFT_POOL_IDLE_MS = 30000;
const FFT_MAX_WORKERS = Math.max(
    1,
    Math.min(4, (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length) - 1)
);
const FFT_COMPUTE_WORKER_PATH = path.join(__dirname, "fftComputeWorker.js");
const POOL_MIN_LEN = 8192;
const POOL_MAX_LEN = 65536;
const POOL_MAX_BYTES = 16 * 1024 * 1024;

function channelWork(channel, opts) {
    if (!channel?.times?.length) return 0;
    const base = Math.max(channel.times.length, Number(opts.fftSize) || 0);
    return channel.texts?.length > 128 ? base * 2 : base;
}

function sameFloat64(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    const len = a.length;
    if (!len) return true;
    if (a[0] !== b[0] || a[len - 1] !== b[len - 1] || a[len >> 1] !== b[len >> 1]) return false;
    for (let i = 1; i < len - 1; i++) if (a[i] !== b[i]) return false;
    return true;
}

// Keep the input readable here if a compute worker exits mid-request. Only owned
// sample arrays use shared memory, never the history blocks or webview payloads.
function createFloat64Pool() {
    const buckets = new Map();
    let bytes = 0;

    function alloc(length) {
        if (length >= POOL_MIN_LEN && length <= POOL_MAX_LEN) {
            const list = buckets.get(length);
            while (list?.length) {
                const view = list.pop();
                bytes -= view.byteLength;
                if (view.buffer.byteLength === length * 8) return view;
            }
        }
        return new Float64Array(new SharedArrayBuffer(length * Float64Array.BYTES_PER_ELEMENT));
    }

    function recycleBuffer(ab) {
        if (
            !(ab instanceof SharedArrayBuffer) ||
            ab.byteLength < POOL_MIN_LEN * 8 ||
            ab.byteLength > POOL_MAX_LEN * 8 ||
            (ab.byteLength & 7) !== 0
        )
            return;
        if (bytes + ab.byteLength > POOL_MAX_BYTES) return;
        const len = ab.byteLength >>> 3;
        let list = buckets.get(len);
        if (!list) buckets.set(len, (list = []));
        for (let i = 0; i < list.length; i++) if (list[i].buffer === ab) return;
        list.push(new Float64Array(ab));
        bytes += ab.byteLength;
    }

    function recycleChannel(channel) {
        if (!channel || channel.sharedView) return;
        if (channel.times instanceof Float64Array && channel.times.byteOffset === 0)
            recycleBuffer(channel.times.buffer);
        if (channel.values instanceof Float64Array && channel.values.byteOffset === 0)
            recycleBuffer(channel.values.buffer);
    }

    function clear() {
        buckets.clear();
        bytes = 0;
    }

    return { alloc, recycleChannel, clear };
}

// The history thread must stay available for appends and viewport reads during
// long transforms. Lazily reuse a bounded compute pool of lightweight fftComputeWorker
// threads, sending batched channels with shared timestamps and recycling Float64 buffers.
function createSpectrumProcessor(pool) {
    const slots = [];
    let nextId = 0;
    let disposed = false;
    let unavailable = false;

    function clearIdle(slot) {
        if (slot.idleTimer) {
            clearTimeout(slot.idleTimer);
            slot.idleTimer = null;
        }
    }

    function dropSlot(slot) {
        const index = slots.indexOf(slot);
        if (index >= 0) slots.splice(index, 1);
        clearIdle(slot);
        const worker = slot.worker;
        slot.worker = null;
        for (const task of slot.pending.values()) {
            if (disposed) task.reject(new Error("History closed"));
            else task.resolve(null);
        }
        slot.pending.clear();
        if (worker) void worker.terminate();
    }

    function armIdle(slot) {
        clearIdle(slot);
        if (disposed || !slot.worker || slot.pending.size) return;
        slot.idleTimer = setTimeout(() => {
            if (!slot.pending.size) dropSlot(slot);
        }, FFT_POOL_IDLE_MS);
        slot.idleTimer.unref?.();
    }

    function spawnSlot() {
        const worker = new Worker(FFT_COMPUTE_WORKER_PATH);
        const slot = { worker, pending: new Map(), idleTimer: null };
        slots.push(slot);
        worker.on("message", ({ id, results, error }) => {
            if (slot.worker !== worker) return;
            const task = slot.pending.get(id);
            if (!task) return;
            slot.pending.delete(id);
            armIdle(slot);
            if (error) task.reject(deserializeError(error));
            else task.resolve(results);
        });
        const failed = () => {
            if (slot.worker !== worker) return;
            unavailable = true;
            dropSlot(slot);
        };
        worker.on("error", failed);
        worker.on("messageerror", failed);
        worker.on("exit", failed);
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

    // A null result signals a transport failure. Computation errors and disposal
    // remain errors. Don't keep launching broken workers on every live frame.
    async function computeBatch(channels, opts) {
        if (disposed) throw new Error("History closed");
        if (unavailable) return null;
        let slot;
        try {
            slot = pickSlot();
        } catch {
            unavailable = true;
            return null;
        }
        const transfer = [];
        const anchor = channels.find((channel) => channel.times?.length)?.times;
        const payloads = channels.map((channel) => {
            let payload = channel;
            if (channel.texts?.length > 128) {
                payload = packChannelForTransfer(channel);
                // Only transfer newly packed data. Retain the original decimal text for fallback.
                if (payload !== channel) transfer.push(payload.exactValues.buffer);
            }
            if (anchor && channel.times !== anchor && sameFloat64(channel.times, anchor))
                payload = { ...payload, times: anchor };
            return payload;
        });
        clearIdle(slot);
        const id = ++nextId;
        return new Promise((resolve, reject) => {
            slot.pending.set(id, { resolve, reject });
            try {
                slot.worker.postMessage({ id, channels: payloads, opts }, transfer);
            } catch {
                unavailable = true;
                dropSlot(slot);
            }
        });
    }

    return {
        computeBatch,
        pool,
        get maxConcurrency() {
            return unavailable ? 0 : FFT_MAX_WORKERS;
        },
        get disposed() {
            return disposed;
        },
        dispose: () => {
            disposed = true;
            pool.clear();
            for (const slot of slots.slice()) dropSlot(slot);
        }
    };
}

async function fft(store, processor, scope, names, range, options = {}, snapshotId, cancelKey, cancelTokens) {
    const opts = normalizeFftOptions(options);
    validateFftRange(range, opts.sourceMode);
    let cancelToken = 0;
    if (cancelKey && cancelTokens) {
        cancelToken = (cancelTokens.get(cancelKey) || 0) + 1;
        cancelTokens.set(cancelKey, cancelToken);
    }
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
    const baseReadPoints = fftReadLimit(opts);
    // In live viewport + auto mode, avoid reading 2x (32768) samples when the tail 16384 samples
    // are strictly in memory with zero recorded gaps/missing blocks; retry at 32768 if an implicit gap appears.
    const speculativeAuto =
        opts.fftSize === "auto" &&
        !!opts.autoSizes &&
        opts.sourceMode === "viewport" &&
        baseReadPoints > AUTO_MAX_SIZE &&
        store.hasCleanMemoryTail(scope, selected, range, AUTO_MAX_SIZE, snapshotId);
    const readPoints = speculativeAuto ? AUTO_MAX_SIZE : baseReadPoints;
    const estWork = selected.length * Math.max(readPoints, Number(opts.fftSize) || 0);
    const mayOffload = estWork >= FFT_OFFLOAD_WORKLOAD;
    const budget = { bytes: 0, limitedNames: new Set() };
    const read = (channels, maxPoints, allowSharedView = false) =>
        store.archiveRawRange(
            scope,
            channels,
            range,
            {
                maxPoints,
                omitFullPresent: true,
                allowSharedView,
                allocFloat64: allowSharedView ? null : processor.pool.alloc
            },
            snapshotId,
            budget
        );
    function check() {
        if (processor.disposed) throw new Error("History closed");
        if (cancelKey && cancelTokens && cancelTokens.get(cancelKey) !== cancelToken)
            throw Object.assign(new Error("Superseded by newer FFT request"), { code: "CHART_FFT_SUPERSEDED" });
        if (store.epochs.get(scope) !== epoch || (snapshotId && store.snapshots.get(snapshotId) !== state))
            throw Object.assign(new Error("History changed during FFT"), { code: "CHART_HISTORY_RESTORE_CANCELLED" });
    }
    check();
    const raw = await read(selected, readPoints, !mayOffload);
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
        // A longer read can only add an earlier run or complete a short run cut at the left edge.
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
    // If speculative 16384 auto read encountered an implicit gap or insufficient run, expand to full 32768 lookback.
    if (speculativeAuto) {
        const expand = [];
        for (let i = 0; i < jobs.length; i++) {
            if (series[i].status !== "ok" || series[i].gapCount > 0) expand.push(i);
        }
        if (expand.length) {
            const expanded = await read(
                expand.map((i) => jobs[i].name),
                baseReadPoints
            );
            check();
            const expandedJobs = expanded.series.map((channel) => ({
                channel:
                    baseReadPoints < opts.maxPoints && channel.truncated && !budget.limitedNames.has(channel.name)
                        ? { ...channel, truncated: false }
                        : channel
            }));
            const expandedResults = await computeAll(expandedJobs);
            const recovered = new Map(expandedResults.map((result) => [result.name, result]));
            for (const i of expand) {
                const result = recovered.get(jobs[i].name);
                if (result) series[i] = result;
            }
        }
    }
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

    async function computeAll(batchJobs) {
        let totalWork = 0;
        for (let i = 0; i < batchJobs.length; i++) totalWork += channelWork(batchJobs[i].channel, opts);
        const out = new Array(batchJobs.length);
        const workerCount =
            totalWork >= FFT_OFFLOAD_WORKLOAD ? Math.min(batchJobs.length, processor.maxConcurrency) : 0;
        if (workerCount) {
            check();
            const groups = Array.from({ length: workerCount }, (_, index) => {
                const start = Math.floor((index * batchJobs.length) / workerCount);
                const end = Math.floor(((index + 1) * batchJobs.length) / workerCount);
                return { start, channels: batchJobs.slice(start, end).map((job) => job.channel) };
            });
            await Promise.all(
                groups.map(async ({ start, channels }) => {
                    const results = await processor.computeBatch(channels, opts);
                    if (results) for (let i = 0; i < channels.length; i++) out[start + i] = results[i];
                })
            );
            check();
        }
        // Only recompute failed groups, using the original read and cancellation
        // token. Never re-read a moving range or spend the archive budget twice.
        let batch;
        for (let i = 0; i < batchJobs.length; i++) {
            if (out[i]) continue;
            if (batch) await new Promise((resolve) => setImmediate(resolve));
            else batch = createFftBatch(opts);
            check();
            out[i] = batch.compute(batchJobs[i].channel);
            check();
        }
        // A failed worker may still be terminating. Do not return its shared
        // inputs to the pool while it could still be reading them.
        if (!workerCount || processor.maxConcurrency) {
            for (const job of batchJobs) processor.pool.recycleChannel(job.channel);
        }
        return out;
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
    const pool = createFloat64Pool();
    const processor = createSpectrumProcessor(pool);
    const cancelTokens = new Map();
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
            if (method === "agentHistory") result = await require("./services/agentHistory").scanHistory(args[0]);
            else if (method === "agentFft") {
                const raw = await fft(
                    store,
                    processor,
                    args[0],
                    args[1],
                    args[2],
                    args[3] || {},
                    undefined,
                    undefined,
                    undefined
                );
                result = {
                    series: raw.series.map((entry) => ({
                        name: entry.name,
                        status: entry.status,
                        peaks: entry.peaks,
                        ...(Number.isFinite(entry.dc) ? { dc: entry.dc } : {}),
                        ...(entry.removeDc === false && entry.magnitudes?.length
                            ? { dcMagnitude: entry.magnitudes[0] }
                            : {}),
                        removeDc: entry.removeDc,
                        window: entry.window,
                        df: entry.df,
                        sampleRateHz: entry.sampleRateHz,
                        nyquistHz: entry.nyquistHz,
                        fftSize: entry.fftSize,
                        sampleCount: entry.sampleCount,
                        gapCount: entry.gapCount,
                        truncated: entry.truncated,
                        resampled: entry.resampled,
                        highJitter: entry.highJitter,
                        analysisRange: entry.analysisRange
                    }))
                };
            } else if (method === "fft")
                result = await fft(
                    store,
                    processor,
                    args[0],
                    args[1],
                    args[2],
                    args[3],
                    args[4],
                    args[5],
                    cancelTokens
                );
            else if (method === "restore") {
                if (store.retiredArchivePaths?.has(args[0].dataPath))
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
                if (method === "clear" || method === "remove") pool.clear();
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
        cancelTokens.clear();
        for (const timer of timers.values()) clearTimeout(timer);
    });
}
if (!isMainThread && require.main === module) {
    run(parentPort, workerData);
}
module.exports = { run, restoreHistory };
