"use strict";

const { MAX_COMPOSITE_BYTES } = require("./dwarf/layoutLimits");
const { SIDEBAR_INTERVAL_MS } = require("./services/multiRatePlan");
const { alignedReadChunks } = require("./xrdapPlan");
const {
    BIN_STREAM_DEFAULT_BATCH_BYTES,
    BIN_STREAM_MAX_PAYLOAD,
    STREAM_BATCH_HDR_SIZE,
    STREAM_MAX_RATE_HZ,
    STREAM_MAX_VARS
} = require("./nearDapProtocol");

const DEFAULT_UNLIMITED_FREQUENCY_HZ = 25000;
const LEGACY_STOP_SAFE_SINGLE_MAX_HZ = 16000;
const LEGACY_STOP_SAFE_MULTI_MAX_HZ = 9900;
const DELTA_TS_RATE_THRESHOLD_HZ = 200;
// Sustained 2M UART stream payload budget (~164 KiB/s, below 200 KB/s wire ceiling) and WS63 SWD CPU budget
// (leaving ~25% headroom for SLE radio, UART TX, and stream control commands).
const UNLIMITED_STREAM_BYTES_PER_SEC = 168000;
const UNLIMITED_SWD_BUDGET_US_PER_SEC = 750000;
const unsupported = (reason) => ({ supported: /** @type {const} */ (false), reason });

function clampStreamRateHz(value, fallback = 30) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    return Math.min(STREAM_MAX_RATE_HZ, Math.max(1, Math.round(num)));
}

function estimateUnlimitedRateHz(streamVars, requestedMaxHz, { legacyStopSafe = false } = {}) {
    let cap = clampStreamRateHz(requestedMaxHz, DEFAULT_UNLIMITED_FREQUENCY_HZ);
    if (!streamVars.length) return cap;
    if (legacyStopSafe) {
        const legacyCap = streamVars.length <= 1 ? LEGACY_STOP_SAFE_SINGLE_MAX_HZ : LEGACY_STOP_SAFE_MULTI_MAX_HZ;
        cap = Math.min(cap, legacyCap);
    }
    let dataBytes = 0;
    for (let i = 0; i < streamVars.length; i++) dataBytes += streamVars[i].size;
    const recordBytes = 2 + dataBytes;
    const bwCapHz = Math.max(1, Math.floor(UNLIMITED_STREAM_BYTES_PER_SEC / recordBytes));

    let estSwdUs;
    if (streamVars.length === 1) {
        estSwdUs = 18;
    } else {
        let runs = 0;
        let extraChunks = 0;
        let i = 0;
        while (i < streamVars.length) {
            const first = streamVars[i];
            const page = first.addr & ~0x3ff;
            let count = 1;
            while (i + count < streamVars.length) {
                const next = streamVars[i + count];
                if (
                    next.size !== first.size ||
                    next.addr !== (first.addr + count * first.size) >>> 0 ||
                    (next.addr & ~0x3ff) !== page
                ) {
                    break;
                }
                count++;
            }
            runs++;
            extraChunks += count - 1;
            i += count;
        }
        estSwdUs = runs * 22 + extraChunks * 10;
    }
    const cpuCapHz = Math.max(1, Math.floor(UNLIMITED_SWD_BUDGET_US_PER_SEC / estSwdUs));
    return clampStreamRateHz(Math.min(cap, bwCapHz, cpuCapHz), DEFAULT_UNLIMITED_FREQUENCY_HZ);
}

/**
 * Merges overlapping static variable ranges and splits them into naturally aligned 1/2/4-byte SWD slots
 * compatible with WS63 onboard autonomous streaming (1..48 slots).
 */
function compileStreamChunks(watches, memoryAp, maxVars) {
    const groups = [];
    const sorted = [...watches].sort((a, b) => a.address - b.address);
    for (const watch of sorted) {
        const end = watch.address + watch.size;
        const previous = groups.at(-1);
        if (previous && watch.address < previous.end) {
            previous.end = Math.max(previous.end, end);
            previous.watches.push(watch);
        } else {
            groups.push({ start: watch.address, end, watches: [watch] });
        }
    }

    const streamVars = [];
    const reads = [];
    for (const group of groups) {
        const groupStart = streamVars.length;
        for (const chunk of alignedReadChunks(group.start, group.end - group.start, memoryAp, 4)) {
            if (streamVars.length === maxVars) return null;
            streamVars.push({
                addr: chunk.addr >>> 0,
                size: chunk.size,
                isDpReg: false
            });
        }
        for (const watch of group.watches) {
            const endAddress = watch.address + watch.size;
            const first = streamVars.findIndex(
                (entry, index) => index >= groupStart && entry.addr + entry.size > watch.address
            );
            let end = first;
            while (end < streamVars.length && streamVars[end].addr < endAddress) end++;
            reads.push({
                ...watch,
                first,
                end,
                offset: watch.address - streamVars[first].addr
            });
        }
    }
    return { streamVars, reads };
}

// A runtime graph describes the entire object, even for a plain member of a class
// containing unrelated pointers. Only follow explicit, constant offsets inside the
// validated root. Sidebar reads still need runtime trees for write metadata.
function fixedGraphScalar(watch) {
    const { runtimeLayout: layout, runtimeSegments: path, address, size } = watch;
    if (!Array.isArray(layout?.types) || !Array.isArray(path) || !path.length || path.length > 64) return null;
    if (
        watch.runtimeSeparateRead ||
        watch.runtimeExpanded?.length ||
        watch.isComposite ||
        watch.runtimeLeaf ||
        watch.isReference ||
        watch.runtimeReferencePath ||
        watch.isPointer ||
        watch.derefPath ||
        watch.bitSize != null ||
        address + size > 0x100000000
    )
        return null;
    if (!watch.runtimeRanges?.some((r) => address >= r.start && address + size <= r.end)) return null;
    let node = layout.types[layout.root];
    if (node?.byteSize !== size || size <= 0) return null;
    let offset = 0;
    for (const step of path) {
        if (node.unobservable || node.stl) return null;
        let child;
        let delta;
        if (step?.kind === "member" && (node.kind === "class" || node.kind === "struct")) {
            const fields = node.fields?.filter((field) => field.name === step.name);
            if (fields?.length !== 1) return null;
            const field = fields[0];
            if (
                field.unobservable ||
                field.isBase ||
                field.virtual ||
                field.expression != null ||
                field.memberRole ||
                field.bitSize != null ||
                field.bitOffset != null ||
                field.dataBitOffset != null
            )
                return null;
            child = layout.types[field.type];
            delta = field.offset;
        } else if (step?.kind === "index" && node.kind === "array") {
            if (
                !Number.isSafeInteger(step.index) ||
                step.index < 0 ||
                !Number.isSafeInteger(node.count) ||
                step.index >= node.count
            )
                return null;
            child = layout.types[node.target];
            if (!child || child.byteSize * node.count !== node.byteSize) return null;
            delta = step.index * child.byteSize;
        } else return null;
        if (
            !Number.isSafeInteger(delta) ||
            delta < 0 ||
            !Number.isSafeInteger(child?.byteSize) ||
            child.byteSize <= 0 ||
            delta + child.byteSize > node.byteSize
        )
            return null;
        offset += delta;
        node = child;
    }
    if (
        node.kind !== "scalar" ||
        node.unobservable ||
        node.isBoolean ||
        node.enumInfo ||
        node.watchType !== watch.type ||
        !/^(?:[iu](?:8|16|32|64)|f(?:32|64))$/.test(watch.type) ||
        node.byteSize * 8 !== Number(watch.type.slice(1))
    )
        return null;
    return { address: address + offset, size: node.byteSize };
}

/**
 * Compiles EmberProbe's multi-rate sampling plan into a WS63 autonomous streaming plan + optional host-polled items.
 */
function compileNearDapPlan({
    graphItems = [],
    sidebarItems = [],
    frequencyHz = 30,
    memoryAp = 0,
    unlimited = false,
    unlimitedFrequencyHz = DEFAULT_UNLIMITED_FREQUENCY_HZ,
    legacyStopSafe = false,
    maxVars = STREAM_MAX_VARS,
    maxBatchBytes = BIN_STREAM_DEFAULT_BATCH_BYTES,
    maxFlushMs = 20
} = {}) {
    const graphNameSet = new Set(graphItems.map((item) => item?.name));
    const sidebarNameSet = new Set(sidebarItems.map((item) => item?.name));
    const byName = new Map();

    for (const item of [...graphItems, ...sidebarItems]) {
        if (!item?.name) return unsupported("invalid_item");
        const runtime = !!item.runtimeLayout;
        const rawSize = Number(item.size);
        const size = runtime ? (Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : 0) : rawSize;
        if (!runtime && (!Number.isSafeInteger(size) || size <= 0 || size > MAX_COMPOSITE_BYTES)) {
            return unsupported("unsupported_size");
        }
        const address = Number(item.address);
        if (!Number.isInteger(address) || address < 0 || address + (runtime ? 0 : size) > 0x100000000) {
            return unsupported("invalid_address");
        }
        const prev = byName.get(item.name);
        if (prev && prev.address !== address) return unsupported("conflicting_address");
        if (!prev || size > prev.size || (runtime && !prev.runtimeLayout)) {
            byName.set(item.name, { ...item, address, size });
        }
    }

    if (!byName.size) return unsupported("empty_plan");

    const graphNames = [...graphNameSet];
    const sidebarNames = [...sidebarNameSet];
    const requestedHz = Math.max(0.1, Number(frequencyHz) || 30);
    const hasGraph = graphNames.length > 0;
    const sidebarHz = 1000 / SIDEBAR_INTERVAL_MS;

    const hardware = [];
    const hostItems = [];
    let compiled = { streamVars: [], reads: [] };
    for (const watch of byName.values()) {
        const sidebar = sidebarNameSet.has(watch.name);
        const fixed = !sidebar && watch.runtimeLayout ? fixedGraphScalar(watch) : null;
        if (fixed || (!watch.runtimeLayout && !watch.runtimeExpanded && !watch.runtimeSeparateRead)) {
            const scheduled = {
                name: watch.name,
                address: fixed?.address ?? watch.address,
                size: fixed?.size ?? watch.size,
                inGraph: graphNameSet.has(watch.name),
                inSidebar: sidebar
            };
            const next = compileStreamChunks([...hardware, scheduled], memoryAp, maxVars);
            if (next) {
                hardware.push(scheduled);
                compiled = next;
                continue;
            }
        }
        hostItems.push(watch);
    }

    let sampleRateHz;
    let graphDiv = 1;
    let sidebarDiv = 1;
    if (!hasGraph) {
        sampleRateHz = clampStreamRateHz(sidebarHz, 20);
        graphDiv = 0;
        sidebarDiv = 1;
    } else if (unlimited) {
        sampleRateHz = estimateUnlimitedRateHz(compiled.streamVars, unlimitedFrequencyHz, { legacyStopSafe });
        graphDiv = 1;
        sidebarDiv = Math.max(1, Math.round(sampleRateHz / sidebarHz));
    } else if (requestedHz < 1) {
        sampleRateHz = 1;
        graphDiv = Math.max(1, Math.round(1 / requestedHz));
        sidebarDiv = 1;
    } else {
        sampleRateHz = clampStreamRateHz(requestedHz, 30);
        graphDiv = 1;
        sidebarDiv = Math.max(1, Math.round(sampleRateHz / sidebarHz));
    }

    const reads = compiled.reads.map((read) => ({
        ...read,
        graphDiv: read.inGraph ? graphDiv : 0,
        sidebarDiv: read.inSidebar ? sidebarDiv : 0
    }));
    const varSizes = compiled.streamVars.map((entry) => entry.size);
    const useDeltaTs = sampleRateHz >= DELTA_TS_RATE_THRESHOLD_HZ;
    const unlimitedActive = unlimited === true && reads.some((read) => read.graphDiv > 0);
    const effectiveFlushMs = Math.max(5, Math.min(50, Math.round(Number(maxFlushMs) || 20)));
    const recordBytes = (useDeltaTs ? 2 : 4) + varSizes.reduce((sum, sz) => sum + sz, 0);
    const minBatchBytes = Math.max(64, STREAM_BATCH_HDR_SIZE + recordBytes);
    const effectiveMaxBatchBytes = Math.max(
        minBatchBytes,
        Math.min(BIN_STREAM_MAX_PAYLOAD, Math.round(Number(maxBatchBytes) || BIN_STREAM_DEFAULT_BATCH_BYTES))
    );

    return {
        supported: /** @type {const} */ (true),
        streamVars: compiled.streamVars,
        varSizes,
        reads,
        hostItems,
        graphNames,
        sidebarNames,
        sampleRateHz,
        useDeltaTs,
        maxBatchBytes: effectiveMaxBatchBytes,
        maxFlushMs: effectiveFlushMs,
        graphPeriodMs: 1000 / requestedHz,
        periodMs: 1000 / sampleRateHz,
        unlimitedActive
    };
}

const isDivDue = (div, sampleIdx) => div === 1 || (div > 1 && sampleIdx % div === 0);

/**
 * Decodes a WS63 stream batch into EmberProbe chart/sidebar frames while preserving hardware microsecond timing.
 * @param {any} batch
 * @param {any} plan
 * @param {{ probeBaseUs: bigint | null, hostBaseMs: number | null, lastDeliveredUs: bigint | null, lastFrameSeq: number | null, lastEndSampleIdx: number | null }} sync
 * @param {number} hostNowMs
 */
function decodeStreamBatchToFrames(batch, plan, sync, hostNowMs) {
    const gaps = [];
    const frames = [];
    let graphFrames = 0;
    let sidebarFrames = 0;
    let sampleBytes = 0;

    if (!batch.samples.length) {
        return { frames, gaps, graphFrames, sidebarFrames, sampleBytes, droppedSamples: 0 };
    }

    const firstProbeUs = batch.samples[0].tsUs;
    if (sync.probeBaseUs === null || sync.hostBaseMs === null) {
        const lastProbeUs = batch.samples[batch.samples.length - 1].tsUs;
        const batchSpanMs = Number(lastProbeUs - firstProbeUs) / 1000;
        sync.probeBaseUs = firstProbeUs;
        sync.hostBaseMs = hostNowMs - Math.max(0, batchSpanMs);
    }

    const probeBaseUs = sync.probeBaseUs;
    const hostBaseUs = BigInt(Math.round(sync.hostBaseMs * 1000));
    let lastDeliveredUs = sync.lastDeliveredUs;

    let droppedSamples = 0;
    const prevEndIdx = sync.lastEndSampleIdx;
    const prevSeq = sync.lastFrameSeq;
    const seqGap = prevSeq !== null && batch.frameSeq > prevSeq + 1;
    const idxGap = prevEndIdx !== null && batch.firstSampleIdx > prevEndIdx;
    if (idxGap) droppedSamples = batch.firstSampleIdx - prevEndIdx;

    if (seqGap || idxGap) {
        const gapStartT = lastDeliveredUs !== null ? Number(lastDeliveredUs) / 1000 : hostNowMs;
        const nextRelUs = firstProbeUs >= probeBaseUs ? firstProbeUs - probeBaseUs : 0n;
        const gapEndT = Math.max(gapStartT, sync.hostBaseMs + Number(nextRelUs) / 1000);
        gaps.push({
            startT: gapStartT,
            endT: gapEndT,
            reason: seqGap ? "neardap_frame_loss" : "neardap_sample_gap",
            ...(droppedSamples > 0 ? { droppedFrames: droppedSamples } : {})
        });
    }

    const swdFailed = batch.hadSwdError;
    const batchSamples = batch.samples;
    const sampleCount = batchSamples.length;
    const reads = plan.reads;
    const readCount = reads.length;
    const singleFastRead =
        readCount === 1 && !swdFailed && reads[0].end - reads[0].first === 1 && reads[0].offset === 0 ? reads[0] : null;

    for (let i = 0; i < sampleCount; i++) {
        const entry = batchSamples[i];
        const sampleIdx = batch.firstSampleIdx + i;
        const relUs = entry.tsUs >= probeBaseUs ? entry.tsUs - probeBaseUs : 0n;
        const rawHostUs = hostBaseUs + relUs;
        const nextUs = lastDeliveredUs === null || rawHostUs > lastDeliveredUs ? rawHostUs : lastDeliveredUs + 1n;
        lastDeliveredUs = nextUs;
        const t = Number(nextUs) / 1000;

        if (singleFastRead) {
            const graph = isDivDue(singleFastRead.graphDiv, sampleIdx);
            const sidebar = isDivDue(singleFastRead.sidebarDiv, sampleIdx);
            if (!graph && !sidebar) continue;
            const raw = entry.rawValues[singleFastRead.first];
            const bytes = raw.length === singleFastRead.size ? raw : raw.subarray(0, singleFastRead.size);
            sampleBytes += bytes.length;
            if (graph) graphFrames++;
            if (sidebar) sidebarFrames++;
            frames.push({
                t,
                samples: [{ name: singleFastRead.name, bytes, failed: false, graph, sidebar }]
            });
            continue;
        }

        const samples = [];
        let hasGraph = false;
        let hasSidebar = false;

        for (let r = 0; r < readCount; r++) {
            const read = reads[r];
            const graph = isDivDue(read.graphDiv, sampleIdx);
            const sidebar = isDivDue(read.sidebarDiv, sampleIdx);
            if (!graph && !sidebar) continue;
            if (swdFailed) {
                samples.push({ name: read.name, bytes: null, failed: true, graph, sidebar });
                continue;
            }
            const chunkCount = read.end - read.first;
            let whole;
            if (chunkCount === 1) {
                whole = entry.rawValues[read.first];
            } else {
                const parts = entry.rawValues.slice(read.first, read.end);
                whole = Buffer.concat(parts);
            }
            const bytes =
                read.offset === 0 && whole.length === read.size
                    ? whole
                    : whole.subarray(read.offset, read.offset + read.size);
            sampleBytes += bytes.length;
            samples.push({ name: read.name, bytes, failed: false, graph, sidebar });
            if (graph) hasGraph = true;
            if (sidebar) hasSidebar = true;
        }

        if (hasGraph) graphFrames++;
        if (hasSidebar) sidebarFrames++;
        if (samples.length) frames.push({ t, samples });
    }

    sync.lastDeliveredUs = lastDeliveredUs;
    sync.lastFrameSeq = batch.frameSeq;
    sync.lastEndSampleIdx = batch.firstSampleIdx + sampleCount;

    return { frames, gaps, graphFrames, sidebarFrames, sampleBytes, droppedSamples };
}

module.exports = {
    DEFAULT_UNLIMITED_FREQUENCY_HZ,
    LEGACY_STOP_SAFE_SINGLE_MAX_HZ,
    LEGACY_STOP_SAFE_MULTI_MAX_HZ,
    DELTA_TS_RATE_THRESHOLD_HZ,
    estimateUnlimitedRateHz,
    compileStreamChunks,
    compileNearDapPlan,
    decodeStreamBatchToFrames
};
