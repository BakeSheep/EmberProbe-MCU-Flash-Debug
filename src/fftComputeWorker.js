"use strict";

const { parentPort, isMainThread } = require("worker_threads");
const { computeBatchFft } = require("./webview/liveWatch/fftEngine");
const { serializeError } = require("./services/errorEnvelope");

function runFftComputeWorker(port) {
    port.on("message", ({ id, channels, opts }) => {
        try {
            const results = computeBatchFft(channels, opts);
            const transfer = [];
            for (const result of results) {
                if ("magnitudes" in result && result.magnitudes?.buffer) transfer.push(result.magnitudes.buffer);
            }
            port.postMessage({ id, results }, transfer);
        } catch (error) {
            port.postMessage({ id, error: serializeError(error) });
        }
    });
}

if (!isMainThread && require.main === module) {
    runFftComputeWorker(parentPort);
}

module.exports = { runFftComputeWorker };
