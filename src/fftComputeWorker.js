"use strict";

const { parentPort, isMainThread } = require("worker_threads");
const { computeBatchFft } = require("./webview/liveWatch/fftEngine");
const { serializeError } = require("./services/errorEnvelope");

const MIN_RECYCLE_BYTES = 8192 * 8;
const MAX_RECYCLE_BYTES = 65536 * 8;

function collectRecyclable(view, seen, recycled) {
    if (!view || !(view instanceof Float64Array)) return;
    const ab = view.buffer;
    if (!ab || ab.byteLength < MIN_RECYCLE_BYTES || ab.byteLength > MAX_RECYCLE_BYTES || seen.has(ab)) return;
    seen.add(ab);
    recycled.push(ab);
}

function runFftComputeWorker(port) {
    port.on("message", ({ id, channels, sharedTimes, opts }) => {
        try {
            if (sharedTimes) {
                for (let i = 0; i < channels.length; i++) {
                    if (channels[i].useSharedTimes) channels[i].times = sharedTimes;
                }
            }
            const results = computeBatchFft(channels, opts);
            const transfer = [];
            const seen = new Set();
            for (let i = 0; i < results.length; i++) {
                const res = results[i];
                if ("magnitudes" in res && res.magnitudes?.buffer) {
                    const ab = res.magnitudes.buffer;
                    seen.add(ab);
                    transfer.push(ab);
                }
            }
            const recycled = [];
            if (sharedTimes) collectRecyclable(sharedTimes, seen, recycled);
            for (let i = 0; i < channels.length; i++) {
                const ch = channels[i];
                if (!ch.useSharedTimes) collectRecyclable(ch.times, seen, recycled);
                collectRecyclable(ch.values, seen, recycled);
            }
            for (let i = 0; i < recycled.length; i++) transfer.push(recycled[i]);
            port.postMessage({ id, results, recycled }, transfer);
        } catch (error) {
            port.postMessage({ id, error: serializeError(error) });
        }
    });
}

if (!isMainThread && require.main === module) {
    runFftComputeWorker(parentPort);
}

module.exports = { runFftComputeWorker };
