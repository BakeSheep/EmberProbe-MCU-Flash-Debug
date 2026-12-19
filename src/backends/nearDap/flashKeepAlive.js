"use strict";

const { SYSTEM_CLOCK } = require("../../samplingClock");
const { canonicalPortKey } = require("../../nearDapDiscovery");

function resolveKeepAliveMeta(host, settings, options, { operations, requireWireless }) {
    const coordinator = host?._probeCoordinator;
    const generation = host?._backendRouter?.generation;
    const config = settings();
    const port = options.serialPort || options.port;
    const owner = operations.find((name) => coordinator?.isActive?.(name));
    const modeOk = requireWireless ? Boolean(config.wireless) : !config.wifi;
    const portOk =
        Boolean(port) &&
        Boolean(config.port) &&
        String(config.port).toLowerCase() !== "auto" &&
        canonicalPortKey(config.port) === canonicalPortKey(port);
    // Auto detection must still enumerate all attached probes and check for ambiguity.
    if (!owner || !coordinator.retainIdle || !modeOk || !config.flashKeepAliveMs || !portOk) {
        return null;
    }
    const key = JSON.stringify([
        canonicalPortKey(port),
        config.mode || (config.wireless ? "sle" : "wired"),
        options.peer || "",
        !!options.peerSave,
        options.highBaudrate,
        generation
    ]);
    return { coordinator, generation, config, owner, key };
}

// The first open of a CH34x port can reset the WS63. Retain only the quiet AT-mode
// handle after EXIT_BIN. Never retain a bridge, a binary session or an authorization.
function createPortKeepAlive(host, settings, clock = SYSTEM_CLOCK, spec) {
    let idle = null;

    function detach() {
        const entry = idle;
        if (entry) {
            idle = null;
            clock.cancel(entry.timer);
            entry.unregister();
        }
        return entry;
    }

    function release() {
        detach()?.serial.closeIdle();
    }

    return function forOperation(options) {
        const meta = resolveKeepAliveMeta(host, settings, options, spec);
        if (!meta) {
            release();
            return null;
        }
        if (idle && idle.key !== meta.key) release();
        return {
            take: () => detach()?.serial,
            park(serial) {
                if (host._backendRouter?.generation !== meta.generation || !serial.closeIdle) return false;
                release();
                const unregister = meta.coordinator.retainIdle(meta.owner, release);
                if (!unregister) return false;
                const timer = clock.schedule(release, meta.config.flashKeepAliveMs);
                timer?.unref?.();
                idle = { serial, timer, unregister, key: meta.key };
                return true;
            }
        };
    };
}

function terminateIdleWorker(worker, timeoutMs = 500) {
    if (!worker) return Promise.resolve();
    if (worker.threadId === -1) return Promise.resolve();
    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = () => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            worker.off?.("message", onMessage);
            worker.off?.("exit", finish);
            worker.off?.("error", finish);
            resolve(undefined);
        };
        const onMessage = (message) => {
            if (message?.event === "idleReleased") finish();
        };
        worker.on?.("message", onMessage);
        worker.once?.("exit", finish);
        worker.once?.("error", finish);
        // Safety bound if a Worker is wedged; normally idleReleased arrives in <1 ms.
        timer = setTimeout(finish, timeoutMs);
        timer?.unref?.();
        try {
            worker.postMessage({ releaseIdle: true });
        } catch {
            finish();
        }
    }).then(() => worker.terminate?.().catch?.(() => {}));
}

// Retain an idle sampling Worker that only holds a quiet AT-mode handle after EXIT_BIN.
// A different operation or config change releases the handle and terminates the Worker.
function createSamplingKeepAlive(host, settings, clock = SYSTEM_CLOCK) {
    const spec = { operations: ["liveWatch", "liveStart"], requireWireless: false };
    let idle = null;

    function detach() {
        const entry = idle;
        if (entry) {
            idle = null;
            clock.cancel(entry.timer);
            entry.unregister();
            entry.cleanup();
        }
        return entry;
    }

    function release() {
        const entry = detach();
        if (!entry) return undefined;
        return terminateIdleWorker(entry.worker);
    }

    return function forSampling(options) {
        const meta = resolveKeepAliveMeta(host, settings, options, spec);
        if (!meta) {
            void release();
            return null;
        }
        if (idle && idle.key !== meta.key) void release();
        return {
            takeWorker: () => detach()?.worker || null,
            releaseWorker: terminateIdleWorker,
            parkWorker(worker) {
                const owner = spec.operations.find((name) => meta.coordinator?.isActive?.(name));
                if (
                    !owner ||
                    host._backendRouter?.generation !== meta.generation ||
                    !worker?.postMessage ||
                    worker.threadId === -1
                ) {
                    return false;
                }
                void release();
                const unregister = meta.coordinator.retainIdle(owner, release);
                if (!unregister) return false;
                const onStop = () => {
                    if (idle?.worker === worker) detach();
                };
                worker.once?.("exit", onStop);
                worker.once?.("error", onStop);
                const cleanup = () => {
                    worker.off?.("exit", onStop);
                    worker.off?.("error", onStop);
                };
                const timer = clock.schedule(() => void release(), meta.config.flashKeepAliveMs);
                timer?.unref?.();
                idle = { worker, timer, unregister, cleanup, key: meta.key };
                return true;
            }
        };
    };
}

function createFlashKeepAlive(host, settings, clock = SYSTEM_CLOCK) {
    return createPortKeepAlive(host, settings, clock, { operations: ["download"], requireWireless: true });
}

function createDirectKeepAlive(host, settings, clock = SYSTEM_CLOCK) {
    return createPortKeepAlive(host, settings, clock, {
        operations: ["chipInfo", "agentRead"],
        requireWireless: false
    });
}

module.exports = {
    createFlashKeepAlive,
    createDirectKeepAlive,
    createSamplingKeepAlive,
    terminateIdleWorker
};
