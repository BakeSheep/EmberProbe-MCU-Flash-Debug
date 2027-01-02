"use strict";
const path = require("path");
const { unpackFrames } = require("./sampling/framePacket");
const { Worker } = require("worker_threads");
const { clampSamplingIntervalMs } = require("./samplingFrequency");
const { deserializeError } = require("./services/errorEnvelope");
const { reportTargetIdentity, reportTargetMismatch } = require("./chip/targetIdentity");
const { validateManagedReadPlan } = require("./liveWatchReadPlan");
const { validateManagedWritePlan } = require("./memoryWrite");
const { normalizeSessionPolicy } = require("./backends/contract");
const {
    assertWorkerSessionFactory,
    getWorkerSessionDefaults,
    resolveWorkerBackendId
} = require("./backends/workerRegistry");
const DEFAULT_WORKER_PATH = path.join(__dirname, "samplingWorker.js");
class SamplingSession {
    constructor(options, handlers = {}, workerPath = DEFAULT_WORKER_PATH) {
        const { idleKeepAlive = null, ...workerOptions } = options || {};
        this.options = workerOptions;
        this.handlers = handlers;
        this._idleKeepAlive = idleKeepAlive;
        this._startFailed = false;
        this._disconnected = false;
        this.mode = workerOptions.mode === "debug" ? "debug" : "standalone";
        this.workerFactoryId = resolveWorkerBackendId(workerOptions);
        this.backendId =
            String(
                workerOptions?.backendId ||
                    workerOptions?.samplingBackend ||
                    workerOptions?.backend ||
                    this.workerFactoryId
            ).trim() || this.workerFactoryId;
        if (workerPath === DEFAULT_WORKER_PATH && workerOptions?.workerFactoryId) {
            assertWorkerSessionFactory(this.workerFactoryId);
        }
        const defaults = getWorkerSessionDefaults(this.workerFactoryId);
        const optionPolicy = {
            ...(workerOptions.sessionPolicy || {}),
            ...(typeof workerOptions.recordConnectionSuccess === "boolean"
                ? { recordConnectionSuccess: workerOptions.recordConnectionSuccess }
                : {})
        };
        this.sessionPolicy = normalizeSessionPolicy({
            ...defaults.sessionPolicy,
            ...optionPolicy
        });
        this.limits = workerOptions.limits || null;
        this.samplingEnabled = false;
        this.deliveryEnabled = this.mode !== "debug";
        this.stopped = false;
        this.generation = 0;
        this._drainingGeneration = null;
        this._workerTargetEpoch = 0;
        this._targetInvalidations = 0;
        this._workerTargetInvalidations = 0;
        this.nextId = 0;
        this.pending = new Map();
        const initialCaps =
            defaults.initialCapabilities || workerOptions.capabilities
                ? { ...(defaults.initialCapabilities || {}), ...(workerOptions.capabilities || {}) }
                : null;
        this._hostCapabilities = initialCaps ? Object.freeze(initialCaps) : null;
        this.capabilities = initialCaps ? this._applyHostCapabilityLocks(initialCaps) : null;
        const workerData = {
            ...workerOptions,
            backendId: this.backendId,
            workerFactoryId: this.workerFactoryId,
            isolated: false
        };
        const reused = this._idleKeepAlive?.takeWorker?.() || null;
        if (reused) {
            this.worker = reused;
            this.worker.postMessage({ reattach: true, options: workerData });
        } else {
            this.worker = new Worker(workerPath, { workerData });
        }
        this._onWorkerMessage = (message) => {
            if (
                this.sessionPolicy.filterStaleDegraded &&
                message.state?.generation !== this.generation &&
                message.event === "onDegraded"
            )
                return;
            if (message.state) {
                if (Number.isSafeInteger(message.state.targetEpoch))
                    this._workerTargetEpoch = Math.max(this._workerTargetEpoch, message.state.targetEpoch);
                if (Number.isSafeInteger(message.state.targetInvalidations))
                    this._workerTargetInvalidations = Math.max(
                        this._workerTargetInvalidations,
                        message.state.targetInvalidations
                    );
                const { childPid } = message.state;
                if (childPid === null || Number.isSafeInteger(childPid)) this.childPid = childPid;
                this.stopped = message.state.stopped;
                if (!this.sessionPolicy.filterStaleDegraded || message.state.generation === this.generation)
                    this.pollingFailed = message.state.pollingFailed === true;
                if (message.state.capabilities && typeof message.state.capabilities === "object") {
                    this.capabilities = this._applyHostCapabilityLocks({
                        ...(this._hostCapabilities || {}),
                        ...(this.capabilities || {}),
                        ...message.state.capabilities
                    });
                }
                if (message.state.limits) this.limits = message.state.limits;
                if (message.state.stats) this._latestStats = message.state.stats;
                if (message.state.generation === this.generation) this.samplingEnabled = message.state.samplingEnabled;
            }
            if (message.event === "samples") {
                try {
                    const drains = this.capabilities?.drainOnStop === true && this._drainingGeneration !== null;
                    for (const batch of message.batch) {
                        const allowDraining = drains && batch.generation === this._drainingGeneration;
                        if (
                            !allowDraining &&
                            (batch.generation !== this.generation || !this.deliveryEnabled || this.stopping)
                        )
                            continue;
                        if (batch.packet) batch.frames = unpackFrames(batch.packet);
                        // Backlog drops and connection recovery mark gaps before later samples.
                        if (batch.gap) this.handlers.onSampleGap?.(batch.gap);
                        else if (batch.frames) {
                            if (typeof this.handlers.onSampleFrames === "function") {
                                this.handlers.onSampleFrames(batch.frames, batch.consumers);
                            } else {
                                for (const frame of batch.frames)
                                    this.handlers.onSample?.(frame.samples, frame.t, batch.consumers);
                            }
                        } else this.handlers.onSample?.(batch.samples, batch.t, batch.consumers);
                    }
                } finally {
                    this.worker.postMessage({ ack: true });
                }
            } else if (message.event === "onTargetIdentity") {
                // The Worker's check observed the target; record it where recordSuccess reads it.
                reportTargetIdentity(...message.args);
            } else if (message.event) {
                if (message.event === "onConnectionConfirmed" && (this.stopping || this.stopped)) return;
                if (message.event === "onDisconnect" || message.event === "onDegraded") this.samplingEnabled = false;
                if (message.event === "onDisconnect") this._disconnected = true;
                if (["onDisconnect", "onDegraded", "onError"].includes(message.event) && message.args[0]?.message) {
                    message.args[0] = deserializeError(message.args[0]);
                    reportTargetMismatch(message.args[0]);
                }
                this.handlers[message.event]?.(...message.args);
            } else {
                const request = this.pending.get(message.id);
                if (!request) return;
                this.pending.delete(message.id);
                if (message.error) {
                    const error = deserializeError(message.error);
                    reportTargetMismatch(error);
                    request.reject(error);
                } else request.resolve({ result: message.result, state: message.state, parked: message.parked });
            }
        };
        this._onWorkerError = (error) => this.fail(error);
        this._onWorkerExit = (code) => {
            this.exited = true;
            if (this.pending.size || !this.stopping) this.fail(new Error(`Sampling worker exited (${code})`));
        };
        this.worker.on("message", this._onWorkerMessage);
        this.worker.on("error", this._onWorkerError);
        this.worker.on("exit", this._onWorkerExit);
    }
    _detachWorkerListeners() {
        if (!this.worker) return;
        this.worker.off("message", this._onWorkerMessage);
        this.worker.off("error", this._onWorkerError);
        this.worker.off("exit", this._onWorkerExit);
    }
    _applyHostCapabilityLocks(capabilities) {
        const merged = { ...capabilities };
        if (Object.hasOwn(merged, "recordConnectionSuccess") && this.sessionPolicy.recordConnectionSuccess === false)
            merged.recordConnectionSuccess = false;
        if (Object.hasOwn(merged, "validateManagedWrites") && this.sessionPolicy.validateManagedWrites === true)
            merged.validateManagedWrites = true;
        if (Object.hasOwn(merged, "batchedFrames") && this.sessionPolicy.batchedFrames === true)
            merged.batchedFrames = true;
        if (Object.hasOwn(merged, "requiresElfIdentityCheck") && this.sessionPolicy.requiresElfIdentityCheck === true)
            merged.requiresElfIdentityCheck = true;
        if (Object.hasOwn(merged, "runtimePointerRanges") && this.sessionPolicy.runtimePointerRanges === true)
            merged.runtimePointerRanges = true;
        if (
            Object.hasOwn(merged, "requiresCleanupConfirmationOnDebugExit") &&
            this.sessionPolicy.requiresCleanupConfirmationOnDebugExit === true
        )
            merged.requiresCleanupConfirmationOnDebugExit = true;
        if (Object.hasOwn(merged, "requiresDynamicCanWrite") && this.sessionPolicy.requiresDynamicCanWrite === true)
            merged.requiresDynamicCanWrite = true;
        return merged;
    }
    fail(error) {
        this.stopped = true;
        this._disconnected = true;
        this.samplingEnabled = false;
        for (const request of this.pending.values()) request.reject(error);
        this.pending.clear();
        if (this.childPid) {
            try {
                process.kill(this.childPid);
            } catch {
                /* Child already exited. */
            }
        }
        if (!this.stopping) this.handlers.onDisconnect?.(error);
    }
    request(method, args = []) {
        if (this.stopped && method !== "stop") return Promise.reject(new Error("Sampling session stopped"));
        if (this.exited) return Promise.reject(new Error("Sampling worker exited"));
        // Invalidate on the host before the Worker can deliver an older transaction result. Acknowledged
        // invalidations are counted separately from worker epochs, which also advance on disconnect/stop.
        if (method === "invalidateTarget") this._targetInvalidations++;
        const id = ++this.nextId;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            try {
                this.worker.postMessage({ id, method, args, generation: this.generation });
            } catch (error) {
                this.pending.delete(id);
                reject(error);
            }
        });
    }
    notify(method, args) {
        this.request(method, args).catch((error) => this.handlers.onError?.(error.message));
    }
    setWatch(items, ramSectionRanges = []) {
        if (this.mode === "debug") validateManagedReadPlan(items);
        this._samplingPlan = null;
        if (this.capabilities?.drainOnStop === true) this.generation++;
        this.notify("setWatch", [items, ramSectionRanges]);
    }
    setSamplingPlan(plan) {
        if (this.mode === "debug") {
            const { MultiRatePlan } = require("./services/multiRatePlan");
            validateManagedReadPlan(new MultiRatePlan(plan).items);
        }
        this._samplingPlan = plan;
        if (this.sessionPolicy.filterStaleDegraded) this.pollingFailed = false;
        this.generation++;
        this.notify("setSamplingPlan", [plan]);
    }
    setIntervalMs(value) {
        const minMs = this.limits?.minIntervalMs ?? 5;
        const maxMs = this.limits?.maxIntervalMs ?? 10000;
        this.options.intervalMs = clampSamplingIntervalMs(value, 100, minMs, maxMs);
        if (this._latestStats) {
            this._latestStats.targetIntervalMs = this.options.intervalMs;
            if (!this._latestStats.unlimitedActive && !this._latestStats.warmingUp)
                this._latestStats.effectiveIntervalMs = this.options.intervalMs;
        }
        this.notify("setIntervalMs", [this.options.intervalMs]);
    }
    stats() {
        const unlimited = this._samplingPlan?.unlimited === true;
        const unlimitedActive = unlimited && this.mode !== "debug" && !!this._samplingPlan?.graphItems?.length;
        return (
            this._latestStats || {
                unlimited,
                unlimitedActive,
                unlimitedSuppressedReason: unlimited && this.mode === "debug" ? "debug" : null,
                limitedBy: unlimitedActive ? "probe" : null,
                hostHoldMs: 0,
                consumers: this._samplingPlan
                    ? {
                          graphHz: 0,
                          sidebarHz: 0,
                          graphTargetHz: unlimitedActive
                              ? null
                              : 1000 / (this._samplingPlan.graphIntervalMs ?? 1000 / 30),
                          sidebarTargetHz: 20,
                          unlimited: unlimitedActive
                      }
                    : undefined,
                targetIntervalMs: this.options.intervalMs ?? 100,
                effectiveIntervalMs: unlimitedActive ? 0 : (this.options.intervalMs ?? 100),
                actualHz: 0,
                bytesPerSecond: 0,
                p95DurationMs: 0,
                missedDeadlines: 0,
                pauseReason: this.stopped ? "stopped" : null,
                adapterSpeedKhz: null,
                baseAdapterSpeedKhz: null,
                adaptiveSpeed: null
            }
        );
    }
    setPauseReason(reason) {
        this._latestStats = { ...this.stats(), pauseReason: reason || null };
        this.notify("setPauseReason", [reason]);
    }
    get targetEpoch() {
        return this._workerTargetEpoch + this._targetInvalidations - this._workerTargetInvalidations;
    }
    get canWrite() {
        return !this.stopped && !this.stopping && this._latestStats?.canWrite === true;
    }
    invalidateTarget(preserveRtt = false) {
        this.notify("invalidateTarget", [preserveRtt]);
    }
    // Holding delivery keeps the sampling clock and generation: queued samples arrive after release.
    setDeliveryHold(held) {
        if (this.deliveryHold === !!held) return;
        this.deliveryHold = !!held;
        this.notify("setDeliveryHold", [this.deliveryHold]);
    }
    setSamplingEnabled(enabled) {
        if (enabled && this.pollingFailed) return false;
        if (enabled && this.samplingEnabled) return true;
        this.generation++;
        this.deliveryEnabled = !!enabled;
        this.samplingEnabled = !!enabled && !this.stopped;
        this.notify("setSamplingEnabled", [enabled]);
        return this.samplingEnabled;
    }
    async start() {
        let response;
        try {
            response = await this.request("start");
        } catch (error) {
            this._startFailed = true;
            throw error;
        }
        this.nativeDebugCleanupPending =
            this.mode === "debug" &&
            this.sessionPolicy.requiresCleanupConfirmationOnDebugExit &&
            !!response.result?.gdbTarget;
        this.samplingEnabled = response.state.samplingEnabled;
        return response.result;
    }
    async readOnce(...args) {
        return (await this.request("readOnce", args)).result;
    }
    async peripheralTransaction(...args) {
        return (await this.request("peripheralTransaction", args)).result;
    }
    async readDescriptor(address, size) {
        return (await this.request("readDescriptor", [address, size])).result;
    }
    async rttControl(...args) {
        return (await this.request("rttControl", args)).result;
    }
    async readChip(...args) {
        return (await this.request("readChip", args)).result;
    }
    async writeAndVerify(...args) {
        if (
            this.mode === "debug" &&
            this.sessionPolicy.validateManagedWrites &&
            Array.isArray(args[0]) &&
            args[0].length
        )
            validateManagedWritePlan(args[0]);
        return (await this.request("writeAndVerify", args)).result;
    }
    async waitForIdle(...args) {
        return (await this.request("waitForIdle", args)).result;
    }
    async waitForExit(...args) {
        return (await this.request("waitForExit", args)).result;
    }
    stop(...args) {
        if (this.exited) return this.stoppedWorkerResult();
        const discardPending = args[0]?.discardPending === true;
        if (discardPending) this._drainingGeneration = null;
        if (!this.stopping) {
            const drains = this.capabilities?.drainOnStop === true;
            const canPark =
                Boolean(this._idleKeepAlive?.parkWorker) &&
                !this.cleanupError &&
                !this.exited &&
                !this._startFailed &&
                !this._disconnected &&
                !this.pollingFailed;
            this._drainingGeneration = drains && !discardPending && this.deliveryEnabled ? this.generation : null;
            this.samplingEnabled = false;
            this.deliveryEnabled = false;
            this.generation++;
            const requestArgs = canPark
                ? [{ ...(args[0] && typeof args[0] === "object" ? args[0] : {}), parkIdle: true }]
                : !drains && typeof args[0] === "object"
                  ? []
                  : args;
            this.stopping = this.request("stop", requestArgs)
                .then(async (response) => {
                    this._drainingGeneration = null;
                    if (response.result !== true) return false;
                    this.nativeDebugCleanupPending = false;
                    if (canPark && response.parked === true) {
                        const worker = this.worker;
                        this._detachWorkerListeners();
                        if (this._idleKeepAlive.parkWorker(worker)) {
                            this.exited = true;
                            this.worker = null;
                            return true;
                        }
                        this.exited = true;
                        await (this._idleKeepAlive.releaseWorker
                            ? this._idleKeepAlive.releaseWorker(worker)
                            : worker.terminate());
                        return this.confirmChildExit();
                    }
                    await this.worker.terminate();
                    return this.confirmChildExit();
                })
                .catch(async (error) => {
                    this._drainingGeneration = null;
                    if (error.code === "PROBE_RS_TARGET_CLEANUP_FAILED" && error.details?.helperExited) {
                        this.cleanupError = error;
                        await this.worker.terminate();
                        return this.stoppedWorkerResult();
                    }
                    if (this.exited) return this.stoppedWorkerResult();
                    throw error;
                })
                .finally(() => {
                    this._drainingGeneration = null;
                    this.stopping = null;
                });
        }
        return this.stopping;
    }
    async stoppedWorkerResult() {
        const exited = await this.confirmChildExit();
        if (this.cleanupError || this.nativeDebugCleanupPending) {
            this.cleanupError ||= Object.assign(
                new Error("The worker exited before confirming probe-rs target cleanup"),
                {
                    code: "PROBE_RS_TARGET_CLEANUP_FAILED",
                    details: { resultUnknown: true }
                }
            );
            this.cleanupError.details.helperExited = exited;
            throw this.cleanupError;
        }
        return exited;
    }
    async confirmChildExit() {
        if (!this.childPid) return true;
        const deadline = Date.now() + 1600;
        do {
            try {
                process.kill(this.childPid, 0);
            } catch (error) {
                if (error.code === "ESRCH") return true;
                return false;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        } while (Date.now() < deadline);
        return false;
    }
}
module.exports = { SamplingSession };
