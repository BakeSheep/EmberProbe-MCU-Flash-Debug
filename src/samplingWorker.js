"use strict";
const { parentPort, workerData, isMainThread } = require("worker_threads");
const { performance } = require("perf_hooks");
const { packFrames } = require("./sampling/framePacket");
const { createWorkerSession } = require("./backends/workerRegistry");
const { backendError } = require("./backends/contract");
const { serializeError } = require("./services/errorEnvelope");
const { MAX_COMPOSITE_DEPTH, MAX_COMPOSITE_NODES, MAX_COMPOSITE_BYTES } = require("./dwarf/layoutLimits");

// Undelivered samples are bounded by bytes, batch count and age; beyond any of them the oldest are dropped.
const MAX_BACKLOG_BYTES = 16 * 1024 * 1024;
const MAX_BACKLOG_BATCHES = 4096;
const MAX_BACKLOG_AGE_MS = 30000;
// Unlimited sampling follows the host: new reads wait once the backlog is this large or this old.
const SOFT_BACKLOG_BYTES = 1024 * 1024;
const SOFT_BACKLOG_BATCHES = 1024;
const HOST_HOLD_AGE_MS = 100;
// One host message carries a bounded chunk, so draining a long backlog never blocks the host for long.
const CHUNK_BATCHES = 256;
const CHUNK_BYTES = 256 * 1024;

function estimateRuntimeBytes(value) {
    let bytes = 0;
    let visits = 0;
    const visit = (entry, depth) => {
        if (bytes > MAX_COMPOSITE_BYTES) return;
        // Member/element arrays add one container edge per runtime tree level.
        if (++visits > MAX_COMPOSITE_NODES || depth > MAX_COMPOSITE_DEPTH * 2 + 4) {
            bytes = MAX_BACKLOG_BYTES + 1;
            return;
        }
        if (typeof entry === "string") bytes += 16 + entry.length * 2;
        else if (!entry || typeof entry !== "object") bytes += 8;
        else if (Array.isArray(entry)) {
            bytes += 32 + entry.length * 8;
            for (const child of entry) {
                visit(child, depth + 1);
                if (bytes > MAX_COMPOSITE_BYTES) break;
            }
        } else {
            bytes += 32;
            for (const key in entry) {
                if (!Object.hasOwn(entry, key)) continue;
                bytes += 16 + key.length * 2;
                visit(entry[key], depth + 1);
                if (bytes > MAX_COMPOSITE_BYTES) break;
            }
        }
    };
    visit(value, 0);
    return bytes > MAX_COMPOSITE_BYTES ? MAX_BACKLOG_BYTES + 1 : bytes;
}

const sampleBytes = (sample) =>
    (sample.bytes?.length || 0) +
    sample.name.length * 2 +
    64 +
    (sample.runtimeTree ? estimateRuntimeBytes(sample.runtimeTree) : 0) +
    (sample.diagnostic ? estimateRuntimeBytes(sample.diagnostic) : 0);

function frameBatchBytes(frames) {
    let bytes = frames.length * 16;
    for (const frame of frames) {
        for (const sample of frame.samples || []) bytes += sampleBytes(sample);
    }
    return bytes;
}

const ALLOWED_WORKER_METHODS = new Set([
    "start",
    "stop",
    "setWatch",
    "setSamplingPlan",
    "setIntervalMs",
    "setPauseReason",
    "setSamplingEnabled",
    "setDeliveryHold",
    "invalidateTarget",
    "readOnce",
    "writeAndVerify",
    "peripheralTransaction",
    "rttControl",
    "readChip",
    "readDescriptor",
    "waitForIdle",
    "waitForExit",
    "stats"
]);

const isSidebarOnly = (entry) => !!entry.consumers && !entry.consumers.graphNames?.length;

// The sidebar shows only the latest value of each variable, so a queued sidebar-only tick is replaced
// by the next one instead of accumulating. Graph ticks are never merged: each one is a waveform point.
function coalesceSidebarEntry(queued, entry) {
    if (!entry.samples || !isSidebarOnly(entry) || entry.preserveSidebarFrames) return 0;
    for (const previous of queued) {
        if (previous.frames) return 0;
    }
    for (let index = queued.length - 1; index >= 0; index--) {
        const previous = queued[index];
        if (previous.gap || !previous.samples) break;
        if (!isSidebarOnly(previous) || previous.preserveSidebarFrames || previous.generation !== entry.generation)
            continue;
        queued.splice(index, 1);
        const names = new Set(entry.samples.map((sample) => sample.name));
        const kept = previous.samples.filter((sample) => !names.has(sample.name));
        if (kept.length) {
            entry.samples = kept.concat(entry.samples);
            entry.bytes += kept.reduce((n, sample) => n + sampleBytes(sample), 0);
        }
        entry.queuedAt = previous.queuedAt;
        return previous.bytes;
    }
    return 0;
}

function trimBacklog(queued, queuedBytes, gap, time) {
    let dropped = 0;
    let nextBytes = queuedBytes;
    let nextGap = gap;
    while (
        queued.length &&
        (nextBytes > MAX_BACKLOG_BYTES ||
            queued.length > MAX_BACKLOG_BATCHES ||
            time - queued[0].queuedAt > MAX_BACKLOG_AGE_MS)
    ) {
        const oldest = queued.shift();
        nextBytes -= oldest.bytes;
        if (oldest.gap) {
            if (nextGap?.generation === oldest.generation) {
                nextGap.gap.endT = Math.max(nextGap.gap.endT, oldest.gap.endT);
                nextGap.gap.sidebar ||= oldest.gap.sidebar;
                delete nextGap.gap.chart;
            } else nextGap = { generation: oldest.generation, gap: oldest.gap };
            continue;
        }
        dropped++;
        const chart = !isSidebarOnly(oldest);
        const sidebar = oldest.preserveSidebarFrames && oldest.consumers?.sidebarNames?.length > 0;
        if (!chart && !sidebar) continue;
        // Consecutive drops of one generation form one interval; a newer plan replaces an older marker.
        const firstT = oldest.frames ? oldest.frames[0].t : oldest.t;
        if (nextGap?.generation === oldest.generation) {
            nextGap.gap.endT = Math.max(nextGap.gap.endT, oldest.t);
            nextGap.gap.batches = (nextGap.gap.batches ?? 0) + 1;
            if (chart) delete nextGap.gap.chart;
        } else {
            nextGap = {
                generation: oldest.generation,
                gap: { startT: firstT, endT: oldest.t, batches: 1, ...(!chart && { chart: false }) }
            };
        }
        if (sidebar) nextGap.gap.sidebar = true;
    }
    return { queuedBytes: nextBytes, gap: nextGap, dropped };
}

function takeFlushBatch(queued, queuedBytes, gap) {
    const batch = [];
    if (gap) batch.push(gap);
    let nextBytes = queuedBytes;
    let bytes = 0;
    while (queued.length && batch.length < CHUNK_BATCHES && (bytes < CHUNK_BYTES || !bytes)) {
        const entry = queued.shift();
        nextBytes -= entry.bytes;
        bytes += entry.bytes;
        batch.push(
            entry.gap
                ? { gap: entry.gap, generation: entry.generation }
                : entry.frames
                  ? {
                        frames: entry.frames,
                        t: entry.t,
                        generation: entry.generation,
                        consumers: entry.consumers
                    }
                  : {
                        samples: entry.samples,
                        t: entry.t,
                        generation: entry.generation,
                        consumers: entry.consumers
                    }
        );
    }
    return { batch, queuedBytes: nextBytes };
}

function packBatch(batch) {
    const transfer = [];
    for (const entry of batch) {
        const packet = packFrames(entry.frames);
        if (!packet) continue;
        delete entry.frames;
        entry.packet = packet;
        transfer.push(packet.data.buffer, packet.times.buffer);
    }
    return transfer;
}

function buildStopArgs(args, parkIdle, onPark) {
    if (!args[0] || typeof args[0] !== "object") return args;
    const next = { ...args[0] };
    delete next.parkIdle;
    if (parkIdle) next.park = onPark;
    return [next];
}

// Keep just the latest sampling configuration while trying a parked serial handle.
// Replay in host order on a cold retry. Never repeat reads, writes or other operations.
function rememberIdleSetup(setup, method, args, delivery) {
    const plan = method === "setWatch" || method === "setSamplingPlan";
    const key = plan ? "plan" : method;
    if (plan) setup.delete("setIntervalMs");
    setup.delete(key);
    setup.set(key, (target) => (delivery !== undefined ? target[method](...args, delivery) : target[method](...args)));
}

async function startWithIdleRetry(session, idle, setup, isCurrent, recreate) {
    try {
        return await session.start(idle);
    } catch (error) {
        if (!isCurrent() || !["NEARDAP_IO", "NEARDAP_BINARY_UNAVAILABLE"].includes(error?.code)) throw error;
        if ((await session.stop({ discardPending: true })) === false || !isCurrent()) throw error;
        const fresh = recreate();
        for (const apply of setup.values()) await apply(fresh);
        if (!isCurrent()) throw error;
        return fresh.start();
    }
}

// The socket/transport, command queue, sampling clock and write exclusion all have one owner.
// Samples are acquired here and queued until the extension host acknowledges a chunk, so a busy host
// delays delivery instead of slowing the clock. Past the backlog budget the oldest batches are dropped and
// the host receives one ordered gap marker, so waveforms break instead of bridging the missing interval.
function run(
    port,
    options,
    makeSession = (config, handlers) => createWorkerSession(config, handlers),
    now = () => performance.now()
) {
    let generation = 0,
        targetInvalidations = 0,
        waiting = false,
        deliveryHold = false,
        queued = [],
        queuedBytes = 0,
        gap = null,
        dropNotified = false,
        droppedBatches = 0,
        draining = false,
        finishDrain = null,
        parkedSerial = null,
        pendingIdleSerial = null,
        idleSetup = null,
        sessionOptions = { ...options, isolated: false },
        session = null;
    function releaseParkedSerial() {
        const serial = parkedSerial;
        parkedSerial = null;
        serial?.closeIdle?.();
    }
    const backlogStats = () => ({
        backlogBatches: queued.length,
        backlogBytes: queuedBytes,
        backlogAgeMs: queued.length ? Math.round(now() - queued[0].queuedAt) : 0,
        droppedBatches,
        deliveryHold
    });
    const stats = () => (typeof session.stats === "function" ? { ...session.stats(), ...backlogStats() } : null);
    const state = () => ({
        generation,
        targetEpoch: session.targetEpoch,
        targetInvalidations,
        samplingEnabled: session.samplingEnabled,
        pollingFailed: !!session._pollFailureLocked,
        stopped: session.stopped,
        childPid: session.server?.child?.pid ?? null,
        capabilities: session.capabilities || null,
        limits: session.limits || null,
        stats: stats()
    });
    const event = (name, args) =>
        port.postMessage({
            event: name,
            args: args.map((value) => (value instanceof Error ? serializeError(value) : value)),
            state: state()
        });
    let preserveSidebarFrames = false;
    function enqueue(entry) {
        queued.push(entry);
        queuedBytes += entry.bytes;
        enforceBudget();
        flush();
        updateHostHold();
    }
    function createSession(nextOptions) {
        /** @type {any} */
        let created = null;
        const isCurrent = () => session === created;
        created = makeSession(nextOptions, {
            onSample(samples, t, consumers, delivery) {
                if (!isCurrent()) return;
                const entry = {
                    samples,
                    t,
                    generation: delivery?.generation ?? generation,
                    preserveSidebarFrames: delivery?.preserveSidebarFrames ?? preserveSidebarFrames,
                    consumers: consumers && { graphNames: consumers.graphNames, sidebarNames: consumers.sidebarNames },
                    bytes: samples.reduce((n, sample) => n + sampleBytes(sample), 0),
                    queuedAt: now()
                };
                coalesceSidebar(entry);
                enqueue(entry);
            },
            onSampleFrames(frames, consumers, delivery) {
                if (!isCurrent() || !Array.isArray(frames) || !frames.length) return;
                enqueue({
                    frames,
                    t: frames[frames.length - 1].t,
                    generation: delivery?.generation ?? generation,
                    preserveSidebarFrames: delivery?.preserveSidebarFrames ?? preserveSidebarFrames,
                    consumers: consumers && { graphNames: consumers.graphNames, sidebarNames: consumers.sidebarNames },
                    bytes: frameBatchBytes(frames),
                    queuedAt: now()
                });
            },
            onSampleGap(marker, delivery) {
                if (!isCurrent()) return;
                enqueue({
                    gap: marker,
                    t: marker.endT,
                    generation: delivery?.generation ?? generation,
                    queuedAt: now(),
                    bytes: 128
                });
            },
            onStatus: (...args) => isCurrent() && event("onStatus", args),
            onConnectionConfirmed: () => isCurrent() && event("onConnectionConfirmed", []),
            onTargetIdentity: (...args) => isCurrent() && event("onTargetIdentity", args),
            onError: (...args) => isCurrent() && event("onError", args),
            onDegraded: (...args) => {
                if (!isCurrent()) return;
                if (created.capabilities?.clearBacklogOnDegraded) clearBacklog();
                event("onDegraded", args);
            },
            onDisconnect: (...args) => isCurrent() && event("onDisconnect", args)
        });
        return created;
    }
    session = createSession(sessionOptions);
    function coalesceSidebar(entry) {
        queuedBytes -= coalesceSidebarEntry(queued, entry);
    }
    function enforceBudget() {
        const trimmed = trimBacklog(queued, queuedBytes, gap, now());
        queuedBytes = trimmed.queuedBytes;
        gap = trimmed.gap;
        if (!trimmed.dropped) return;
        droppedBatches += trimmed.dropped;
        if (dropNotified) return;
        dropNotified = true;
        event("onError", [
            Object.assign(
                new Error(
                    "Extension host is not consuming samples; the oldest queued samples were dropped and sampling continues."
                ),
                { code: "SAMPLING_HOST_BACKLOG" }
            )
        ]);
    }
    function updateHostHold() {
        session.setHostHold?.(
            session.unlimitedActive &&
                queued.length > 0 &&
                (queuedBytes >= SOFT_BACKLOG_BYTES ||
                    queued.length >= SOFT_BACKLOG_BATCHES ||
                    now() - queued[0].queuedAt >= HOST_HOLD_AGE_MS)
        );
    }
    function flush() {
        if (waiting || deliveryHold || (!queued.length && !gap)) return;
        const flushed = takeFlushBatch(queued, queuedBytes, gap);
        queuedBytes = flushed.queuedBytes;
        gap = null;
        waiting = true;
        const transfer = packBatch(flushed.batch);
        port.postMessage({ event: "samples", batch: flushed.batch, state: state() }, transfer);
    }
    function clearBacklog() {
        queued = [];
        queuedBytes = 0;
        gap = null;
    }
    async function stopWithDrain(args) {
        const discard = args[0]?.discardPending === true;
        if (discard) clearBacklog();
        draining = !discard;
        if (draining) deliveryHold = false;
        try {
            return await session.stop(...args);
        } finally {
            if (draining) {
                flush();
                if (waiting) await new Promise((resolve) => (finishDrain = resolve));
                draining = false;
            }
        }
    }
    port.on("message", async (message) => {
        if (message.ack) {
            waiting = false;
            // A drained backlog ends the busy episode; the next overflow is reported again.
            if (!queued.length) dropNotified = false;
            flush();
            if (!waiting && finishDrain) {
                const finish = finishDrain;
                finishDrain = null;
                finish();
            }
            updateHostHold();
            return;
        }
        if (message.releaseIdle) {
            releaseParkedSerial();
            port.postMessage({ event: "idleReleased" });
            return;
        }
        if (message.reattach) {
            const reused = parkedSerial;
            parkedSerial = null;
            clearBacklog();
            generation = 0;
            targetInvalidations = 0;
            waiting = false;
            deliveryHold = false;
            draining = false;
            finishDrain = null;
            preserveSidebarFrames = false;
            dropNotified = false;
            droppedBatches = 0;
            pendingIdleSerial = reused;
            idleSetup = reused ? new Map() : null;
            sessionOptions = { ...message.options, isolated: false };
            session = createSession(sessionOptions);
            return;
        }
        const { id, method, args } = message;
        try {
            if (!ALLOWED_WORKER_METHODS.has(method)) throw new Error("Unknown sampling operation");
            const drainsOnStop = session.capabilities?.drainOnStop === true;
            const setsGeneration =
                method === "setSamplingEnabled" ||
                method === "setSamplingPlan" ||
                (drainsOnStop && method === "setWatch");
            if (setsGeneration) generation = message.generation;
            if (method === "setSamplingPlan") preserveSidebarFrames = args[0]?.preserveSidebarFrames === true;
            if (method === "setWatch") preserveSidebarFrames = false;
            // setSamplingPlan changes the host generation, so its queued old-generation batches are stale.
            // setWatch keeps the generation: retain its queued batches until the host acknowledges them.
            if (!drainsOnStop && session.unlimitedActive && ["stop", "setSamplingPlan"].includes(method))
                clearBacklog();
            let result;
            let parkIdle = false;
            if (method === "setDeliveryHold") {
                // The host pauses delivery (for example while its archive drains) without pausing acquisition.
                deliveryHold = !draining && args[0] === true;
                flush();
            } else if (method === "invalidateTarget") {
                // The runtime increments synchronously. Publish its epoch and this acknowledgment together,
                // before awaiting, so concurrent responses cannot count the host invalidation twice.
                result = session.invalidateTarget(args[0] === true);
                targetInvalidations++;
                result = await result;
            } else if (method === "stats") result = stats();
            else if (typeof session[method] !== "function") {
                throw backendError("BACKEND_UNSUPPORTED", `Sampling session does not support ${method}`);
            } else if (method === "start" && pendingIdleSerial) {
                const idle = pendingIdleSerial;
                pendingIdleSerial = null;
                const setup = idleSetup;
                const current = () => setup === idleSetup;
                const recreate = () => (session = createSession(sessionOptions));
                try {
                    result = await startWithIdleRetry(session, idle, setup, current, recreate);
                } finally {
                    if (current()) idleSetup = null;
                }
            } else if (method === "stop") {
                idleSetup = null;
                pendingIdleSerial?.closeIdle?.();
                pendingIdleSerial = null;
                parkIdle = args[0]?.parkIdle === true;
                const stopArgs = buildStopArgs(args, parkIdle, (serial) => {
                    if (!serial?.closeIdle) return false;
                    releaseParkedSerial();
                    parkedSerial = serial;
                    return true;
                });
                try {
                    result = drainsOnStop ? await stopWithDrain(stopArgs) : await session.stop(...stopArgs);
                    if (result !== true) releaseParkedSerial();
                } catch (error) {
                    releaseParkedSerial();
                    throw error;
                }
            } else if (drainsOnStop && setsGeneration) {
                const delivery = { generation, preserveSidebarFrames };
                const config = method === "setWatch" ? [args[0], args[1]] : [args[0]];
                if (idleSetup) rememberIdleSetup(idleSetup, method, config, delivery);
                result = await session[method](...config, delivery);
            } else {
                if (idleSetup && (method === "setIntervalMs" || method === "setPauseReason"))
                    rememberIdleSetup(idleSetup, method, args);
                result = await session[method](...args);
            }
            updateHostHold();
            port.postMessage({
                id,
                result,
                state: state(),
                ...(parkIdle ? { parked: Boolean(parkedSerial) } : {})
            });
        } catch (error) {
            port.postMessage({
                id,
                error: serializeError(error),
                state: state()
            });
        }
    });
    port.on("close", () => {
        idleSetup = null;
        releaseParkedSerial();
        pendingIdleSerial?.closeIdle?.();
        pendingIdleSerial = null;
        clearBacklog();
        finishDrain?.();
        session.setHostHold?.(false);
        void Promise.resolve(session.stop()).catch(() => {});
    });
}
if (!isMainThread && require.main === module) run(parentPort, workerData);
module.exports = { run, estimateRuntimeBytes, frameBatchBytes };
