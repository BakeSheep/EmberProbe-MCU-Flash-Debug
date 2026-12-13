"use strict";

const { CACHE_KEYS } = require("../cacheKeys");
const { collectRuntimeHistoryLeaves } = require("./liveWatchService");
const { RuntimeSampleHold } = require("./runtimeSampleHold");

/**
 * Decodes and delivers a batch of `{ t, samples }` frames from any high-rate streaming backend
 * (such as XR-DAP or future wireless/DMA samplers) to chart consumers, history archive, and sidebar.
 *
 * @param {any} controller
 * @param {Array<{ t: number, samples: any[] }>} frames
 * @param {{ graphNames?: Iterable<string>, sidebarNames?: Iterable<string> }} [consumers]
 */
function deliverRawSampleFrames(controller, frames, consumers) {
    if (!Array.isArray(frames) || !frames.length) return;
    const types = controller.cachedConsumerTypes();
    const graphNames = consumers && new Set(consumers.graphNames);
    const sidebarNames = consumers && new Set(consumers.sidebarNames);
    const lastFrame = frames[frames.length - 1];
    let maxFrameT = -Infinity;
    for (let i = 0; i < frames.length; i++) {
        const ft = frames[i].t;
        if (Number.isFinite(ft) && ft > maxFrameT) maxFrameT = ft;
    }
    if (Number.isFinite(maxFrameT)) controller.host._historyFeed?.noteSampleTime?.(maxFrameT);

    for (const entry of controller.chartConsumers()) {
        if (
            !entry.historySignature ||
            (entry.archiveOnly && entry.historyScope !== controller.host._debugSamplingScope(entry.watchKey))
        ) {
            controller.host._historyFeed.configure(entry, frames[0].t);
        }
        const scope = controller.host._debugSamplingScope(entry.watchKey);
        const graphTypeMap = types.graphs.get(entry.watchKey);
        const compMap = controller.compositeMap(entry.watchKey);
        let historyTypeMap = entry.historyTypes || graphTypeMap;
        let archiveNames = entry.archiveNames;
        let historyIdentities = entry.historyIdentities;
        let hasHistoryItems = Boolean(entry.historyItems);
        const historyBatch = [];
        const archiveRows = [];
        let lastDecoded = null;
        let lastDecodedT = null;
        let entryMaxT = -Infinity;

        const archiveNameCache = new Map();
        const resolveArchiveName = (name) => {
            let resolved = archiveNameCache.get(name);
            if (resolved !== undefined) return resolved;
            resolved = archiveNames?.get(name);
            if (!resolved) {
                const spec = historyTypeMap?.get(name);
                const type = typeof spec === "string" ? spec : spec?.type;
                resolved = `${name} [${type}]`;
            }
            archiveNameCache.set(name, resolved);
            return resolved;
        };
        const clearedAt = entry.historyClearedAt;

        for (let fi = 0; fi < frames.length; fi++) {
            const frame = frames[fi];
            const t = frame.t;
            if (clearedAt !== undefined && t <= clearedAt) continue;
            const srcSamples = frame.samples;
            let rawSamples;
            if (srcSamples.length === 1) {
                const only = srcSamples[0];
                if (only.graph === false || (graphNames && !graphNames.has(only.name))) continue;
                rawSamples = srcSamples;
            } else {
                rawSamples = [];
                for (let si = 0; si < srcSamples.length; si++) {
                    const sample = srcSamples[si];
                    if (sample.graph !== false && (!graphNames || graphNames.has(sample.name))) {
                        rawSamples.push(sample);
                    }
                }
                if (!rawSamples.length) continue;
            }
            if (Number.isFinite(t) && t > entryMaxT) entryMaxT = t;
            const decoded = controller.host._liveWatchService.decodeConsumerSamples(
                rawSamples,
                t,
                graphTypeMap,
                compMap,
                entry.latestSamples
            );
            if (decoded.scalarSamples.length || decoded.compositeSamples.length) {
                lastDecoded = decoded;
                lastDecodedT = t;
            }
            const runtimeLeaves = decoded.compositeSamples.length
                ? collectRuntimeHistoryLeaves(
                      decoded.compositeSamples,
                      controller.host._scalarWatchList(entry.watchKey),
                      controller.panelRuntimeExpansions(entry.watchKey),
                      (entry.runtimeHistoryLeaves ||= new Map())
                  )
                : { samples: [], added: false };
            if (runtimeLeaves.added) {
                controller.host._historyFeed.configure(entry, t);
                historyTypeMap = entry.historyTypes || graphTypeMap;
                archiveNames = entry.archiveNames;
                historyIdentities = entry.historyIdentities;
                hasHistoryItems = Boolean(entry.historyItems);
                archiveNameCache.clear();
            }
            const recorded = hasHistoryItems
                ? controller.host._liveWatchService.decodeHistorySamples(
                      rawSamples,
                      t,
                      entry.historyItems,
                      runtimeLeaves.samples.length
                          ? runtimeLeaves.samples.concat(decoded.scalarSamples)
                          : decoded.scalarSamples
                  )
                : decoded.scalarSamples;
            if (!recorded.length) continue;
            const archiveSamples = new Array(recorded.length);
            for (let ri = 0; ri < recorded.length; ri++) {
                const sample = recorded[ri];
                historyBatch.push(sample);
                const archiveName = resolveArchiveName(sample.name);
                const historyIdentity = historyIdentities?.get(sample.name);
                archiveSamples[ri] = historyIdentity
                    ? { ...sample, name: archiveName, historyIdentity }
                    : { ...sample, name: archiveName };
            }
            archiveRows.push({ timestampMs: t, samples: archiveSamples });
        }

        if (Number.isFinite(entryMaxT)) controller.host._historyFeed?.noteSampleTime?.(entryMaxT, entry);
        if (entry.ready && lastDecoded) {
            controller._postWebviewBatch(entry, lastDecoded.scalarSamples, lastDecoded.compositeSamples, lastDecodedT);
        }
        if (historyBatch.length && controller.host._chartHistory && !entry.archiveOnly) {
            controller.host._historyFeed.queueAppend(entry, historyBatch, lastFrame.t);
        }
        if (archiveRows.length) {
            controller.host._samplingArchive.appendFrames(archiveRows, scope);
        }
    }

    if (!sidebarNames || sidebarNames.size > 0) {
        const latest = new Map();
        for (let i = frames.length - 1; i >= 0 && (!sidebarNames || latest.size < sidebarNames.size); i--) {
            for (const sample of frames[i].samples) {
                if (
                    sample.sidebar !== false &&
                    (!sidebarNames || sidebarNames.has(sample.name)) &&
                    !latest.has(sample.name)
                )
                    latest.set(sample.name, { ...sample, t: frames[i].t });
            }
        }
        const sidebarRaw = [...latest.values()];
        if (sidebarRaw.length) {
            const sidebar = controller.host._liveWatchService.decodeConsumerSamples(
                sidebarRaw,
                lastFrame.t,
                types.sidebar,
                controller.compositeMap(CACHE_KEYS.sidebarWatchList),
                controller.host._latestSidebarSamples,
                controller.host._writes?.sidebarWriteContext?.()?.id ?? null
            );
            if (sidebar.scalarSamples.length || sidebar.compositeSamples.length) {
                controller._postSidebarBatch(sidebar.scalarSamples, sidebar.compositeSamples, lastFrame.t);
            }
        }
    }
}

/**
 * Decodes and delivers a single frame of samples from any sampling source (managed sampling, worker,
 * or paused DAP reads) to chart consumers, history archive, and sidebar.
 *
 * @param {any} controller
 * @param {any[]} samples
 * @param {number} t
 * @param {{ graphNames?: Iterable<string>, sidebarNames?: Iterable<string> }} [consumers]
 */
function deliverRawSamples(controller, samples, t, consumers) {
    if (!controller.nativeElfMatches()) return;
    // Every source (managed sampling, worker, paused DAP reads) passes the same hold, so a runtime
    // object keeps its last consistent tree through transient misses (see runtimeSampleHold.js).
    samples = (controller.host._runtimeSampleHold ||= new RuntimeSampleHold()).apply(samples, t);
    let maxSampleT = -Infinity;
    for (const sample of samples) {
        const sampleT = sample.t ?? t;
        if (Number.isFinite(sampleT) && sampleT > maxSampleT) maxSampleT = sampleT;
    }
    if (Number.isFinite(maxSampleT)) controller.host._historyFeed?.noteSampleTime?.(maxSampleT);
    const types = controller.cachedConsumerTypes();
    const graphNames = consumers && new Set(consumers.graphNames);
    const sidebarNames = consumers && new Set(consumers.sidebarNames);
    const graphSamples = graphNames ? samples.filter((sample) => graphNames.has(sample.name)) : samples;
    for (const entry of controller.chartConsumers()) {
        if (
            !entry.historySignature ||
            (entry.archiveOnly && entry.historyScope !== controller.host._debugSamplingScope(entry.watchKey))
        )
            controller.host._historyFeed.configure(entry, t);
        const currentSamples =
            entry.historyClearedAt === undefined
                ? graphSamples
                : graphSamples.filter((sample) => (sample.t ?? t) > entry.historyClearedAt);
        let entryMaxT = -Infinity;
        for (const sample of currentSamples) {
            const sampleT = sample.t ?? t;
            if (Number.isFinite(sampleT) && sampleT > entryMaxT) entryMaxT = sampleT;
        }
        if (Number.isFinite(entryMaxT)) controller.host._historyFeed?.noteSampleTime?.(entryMaxT, entry);
        const decoded = controller.host._liveWatchService.decodeConsumerSamples(
            currentSamples,
            t,
            types.graphs.get(entry.watchKey),
            controller.compositeMap(entry.watchKey),
            entry.latestSamples
        );
        if (entry.ready && (decoded.scalarSamples.length || decoded.compositeSamples.length)) {
            controller._postWebviewBatch(entry, decoded.scalarSamples, decoded.compositeSamples, t);
        }
        // Scalars of runtime trees become silent channels as they appear, like static composite members.
        const runtimeLeaves = decoded.compositeSamples.length
            ? collectRuntimeHistoryLeaves(
                  decoded.compositeSamples,
                  controller.host._scalarWatchList(entry.watchKey),
                  controller.panelRuntimeExpansions(entry.watchKey),
                  (entry.runtimeHistoryLeaves ||= new Map())
              )
            : { samples: [], added: false };
        if (runtimeLeaves.added) controller.host._historyFeed.configure(entry, t);
        // Keep every panel's decoding and type changes separate in exported history.
        const recorded = entry.historyItems
            ? controller.host._liveWatchService.decodeHistorySamples(
                  currentSamples,
                  t,
                  entry.historyItems,
                  runtimeLeaves.samples.concat(decoded.scalarSamples)
              )
            : decoded.scalarSamples;
        const graphTypes =
            entry.historyTypes ||
            new Map(
                entry.historyItems
                    ? entry.historyItems.map((item) => [item.name, item.type])
                    : types.graphs.get(entry.watchKey)
            );
        const archiveNames = entry.archiveNames;
        if (recorded.length && controller.host._chartHistory && !entry.archiveOnly)
            controller.host._historyFeed.queueAppend(entry, recorded, t);
        controller.host._samplingArchive.append(
            recorded.map((sample) => {
                let archiveName = archiveNames?.get(sample.name);
                if (!archiveName) {
                    const spec = graphTypes.get(sample.name);
                    const type = typeof spec === "string" ? spec : spec.type;
                    archiveName = `${sample.name} [${type}]`;
                }
                const historyIdentity = entry.historyIdentities?.get(sample.name);
                return {
                    ...sample,
                    name: archiveName,
                    ...(historyIdentity ? { historyIdentity } : {})
                };
            }),
            t,
            controller.host._debugSamplingScope(entry.watchKey)
        );
    }
    const sidebar = controller.host._liveWatchService.decodeConsumerSamples(
        sidebarNames ? samples.filter((sample) => sidebarNames.has(sample.name)) : samples,
        t,
        types.sidebar,
        controller.compositeMap(CACHE_KEYS.sidebarWatchList),
        controller.host._latestSidebarSamples,
        controller.host._writes?.sidebarWriteContext?.()?.id ?? null
    );
    if (sidebar.scalarSamples.length || sidebar.compositeSamples.length) {
        controller._postSidebarBatch(sidebar.scalarSamples, sidebar.compositeSamples, t);
    }
}

module.exports = { deliverRawSampleFrames, deliverRawSamples };
