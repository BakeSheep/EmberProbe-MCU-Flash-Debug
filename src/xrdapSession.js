"use strict";

const { SYSTEM_CLOCK } = require("./samplingClock");
const { getXrDapNative, decodePackedFrames } = require("./xrdapNative");
const { alignedReadChunks, compileXrDapPlan, isXrDapMemoryAp, MAX_XRDAP_ITEMS } = require("./xrdapPlan");
const { decodeSubscriptionValues, hasMissingTick } = require("./xrdapFrames");
const { MAX_COMPOSITE_BYTES } = require("./dwarf/layoutLimits");
const { MAX_DEBUG_CYCLE_MS } = require("./liveWatchReadPlan");
const { RuntimeObjectReader } = require("./services/runtimeObjectReader");
const { SIDEBAR_INTERVAL_MS } = require("./services/multiRatePlan");
const { validatePeripheralRequest } = require("./memoryWrite");
const { sameTarget, targetMismatchError } = require("./chip/targetIdentity");
const { validateWritePreconditions, verifyWritePreconditions } = require("./writePreconditions");
const { assertSidebarWriteCurrent } = require("./writeAccess");
const { transactXrDapRtt } = require("./xrdapRtt");
const { MAX_TARGET_TRANSACTION_MS } = require("./rttTarget");
const {
    controlCortexM,
    readChipInfo,
    readFaultInfo,
    identityReads,
    formatIdentityWord
} = require("./hardware/cortexMCore");
const { validateScalarWriteItems } = require("./sampling/streamWriteOps");

const CAP_WRITE = 1 << 1;
const CAP_SAMPLE = 1 << 2;
const CAP_8_BYTE = 1 << 3;
const POLL_BUFFER_BYTES = 64 * 1024;
const MAX_DRAIN_ITERATIONS = 128;
const READ_FAILURE_WINDOW_MS = 1500;
const HOST_POLL_ITEMS = 8;
const HOST_POLL_BYTES = 16 * 1024;
const HOST_POLL_BUDGET_MS = 30;
const MAX_PENDING_HOST_FRAMES = 32;
// SUB_START (0x83) returns 0x04 when the probe cannot read the AP's CSW. A clock above the
// probe's stable range is the usual cause, so retry once at the xrdap host default.
const SUB_START_COMMAND = 0x83;
const STATUS_NO_TARGET = 0x04;
const FALLBACK_CLOCK_HZ = 4_000_000;

function staticReadBytes(res, size) {
    if (!res || res.status !== 0) return null;
    if (res.bytes) {
        const bytes = Buffer.from(res.bytes);
        return bytes.length >= size ? bytes.subarray(0, size) : null;
    }
    if (typeof res.value64 === "bigint") {
        const le = Buffer.alloc(8);
        le.writeBigUInt64LE(BigInt.asUintN(64, res.value64), 0);
        return le.subarray(0, size);
    }
    if (size > 4 || !Number.isInteger(res.value)) return null;
    const le = Buffer.alloc(4);
    le.writeUInt32LE(res.value >>> 0);
    return le.subarray(0, size);
}

function validateXrDapWriteItems(items) {
    return validateScalarWriteItems(items, {
        errorCode: "XRDAP_UNSUPPORTED_WRITE_ITEM",
        label: "XRDAP write"
    });
}

function* writeBatches(plan, ap, maxItems, maxWidth, recheckEachItem) {
    let batch = [];
    for (const [index, item] of plan.entries()) {
        for (const { size, offset, addr } of alignedReadChunks(item.address, item.size, ap, maxWidth)) {
            batch.push({ index, ap, size, addr, bytes: item.bytes.subarray(offset, offset + size) });
            if (batch.length === maxItems) {
                yield batch;
                batch = [];
            }
        }
        if (recheckEachItem && batch.length) {
            yield batch;
            batch = [];
        }
    }
    if (batch.length) yield batch;
}

class XrDapSamplingSession {
    constructor(options = {}, handlers = {}) {
        this.options = options;
        this.handlers = handlers;
        this.clock = options.clock || SYSTEM_CLOCK;
        this.native = options.native || getXrDapNative();
        this.spec = options.spec || "";
        this.clockHz = Number(options.clockHz) > 0 ? Number(options.clockHz) : 4_000_000;
        this.unlimitedPeriodUs = Number(options.unlimitedPeriodUs) > 0 ? Number(options.unlimitedPeriodUs) : 200;
        this.target = options.target || "";
        this.targetCheck = options.targetCheck || null;
        this.memoryAp = options.xrdapMemoryAp;

        this._handle = null;
        this._closeFailed = false;
        this._queue = Promise.resolve();
        this._pollTimer = null;
        this._hostPollTimer = null;
        this._hostPolling = null;
        this._maxReadItems = MAX_XRDAP_ITEMS;
        this._maxReadWidth = 8;
        this._supportsSampling = false;
        this._pollBuffer = Buffer.allocUnsafe(POLL_BUFFER_BYTES);
        this._plan = null;
        this._compiled = null;
        this._subscription = null;
        this._lastDeliveredUs = null;
        this._lastDropped = 0;
        this._lastSkipped = 0;
        this._lastFailedValues = 0;
        this._rateWindow = { startedAt: this._nowMs(), frames: 0, graphFrames: 0, sidebarFrames: 0, bytes: 0 };
        this._frameHz = 0;
        this._graphHz = 0;
        this._sidebarHz = 0;
        this._bytesPerSecond = 0;
        this._missedDeadlines = 0;
        this._backlogBytes = 0;
        this._ringBytes = 0;
        this._failedReads = 0;
        this._allReadsFailedSinceMs = null;
        this._readRecovery = null;
        this._verifyReadsByMs = 0;

        this.samplingEnabled = false;
        this.stopped = false;
        this._discardPending = false;
        this.connectionFailed = false;
        this.clockFallback = null;
        this.server = null;
        this._writeSupported = false;
        this._reconnecting = false;
        this._pollFailureLocked = false;
        this._targetEpoch = 0;
        this._pauseReason = null;
        this._hostHold = false;
        this._deliveryHold = false;
        this.capabilities = { drainOnStop: true, noWriteHaltRisk: true, requiresDynamicCanWrite: true };
    }

    get targetEpoch() {
        return this._targetEpoch;
    }

    get unlimitedActive() {
        return this._compiled?.unlimitedActive === true;
    }

    get recoveringReads() {
        return this._readRecovery?.state === "restarting" || this._readRecovery?.state === "verifying";
    }

    get canWrite() {
        return (
            this._writeSupported &&
            !!this._handle &&
            !this.stopped &&
            !this.connectionFailed &&
            !this.recoveringReads &&
            !this._reconnecting
        );
    }

    _enqueue(task) {
        const next = this._queue.then(task, task);
        this._queue = next.catch(() => {});
        return next;
    }

    _cancelPollTimer() {
        if (this._pollTimer !== null) {
            this.clock.cancel(this._pollTimer);
            this._pollTimer = null;
        }
    }

    _cancelHostPoll() {
        if (this._hostPollTimer !== null) this.clock.cancel(this._hostPollTimer);
        this._hostPollTimer = null;
        this._hostPolling = null;
    }

    setWatch(items, ramSectionRanges = [], delivery) {
        this.setSamplingPlan({ sidebarItems: items || [], ramSectionRanges, graphIntervalMs: 50 }, delivery);
    }

    setSamplingPlan(plan, delivery = this._delivery) {
        this._delivery = delivery;
        this._plan = plan || null;
        this._compileSamplingPlan();
        if (!this.stopped && this._handle && this.samplingEnabled) void this._reconfigureSampling();
    }

    _compileSamplingPlan() {
        const plan = this._plan;
        const frequencyHz =
            plan?.graphIntervalMs > 0 ? 1000 / Number(plan.graphIntervalMs) : this.options.frequencyHz || 30;
        const compiled = compileXrDapPlan({
            graphItems: plan?.graphItems || [],
            sidebarItems: plan?.sidebarItems || [],
            ramSectionRanges: plan?.ramSectionRanges || [],
            frequencyHz,
            memoryAp: this.memoryAp,
            unlimited: plan?.unlimited === true,
            unlimitedPeriodUs: this.unlimitedPeriodUs,
            maxItems: this._maxReadItems,
            maxWidth: this._maxReadWidth
        });
        this._compiled = compiled.supported ? compiled : null;
    }

    setIntervalMs(intervalMs) {
        if (!this._plan || !Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs === this._plan.graphIntervalMs)
            return;
        this.setSamplingPlan({ ...this._plan, graphIntervalMs: intervalMs });
    }

    setSamplingEnabled(enabled, delivery = this._delivery) {
        this._delivery = delivery;
        const next = !!enabled && !this.stopped && !this.connectionFailed;
        if (this.samplingEnabled === next) return this.samplingEnabled;
        this.samplingEnabled = next;
        if (this._handle && !this.stopped) {
            void this._reconfigureSampling();
        }
        return this.samplingEnabled;
    }

    setDeliveryHold(held) {
        this._deliveryHold = !!held;
    }

    setHostHold(held) {
        this._hostHold = !!held;
    }

    setPauseReason(reason) {
        this._pauseReason = reason || null;
    }

    invalidateTarget() {
        this._targetEpoch++;
        return this._targetEpoch;
    }

    stats() {
        const unlimited = this._plan?.unlimited === true;
        const unlimitedActive = this.unlimitedActive;
        const compiled = this._subscription?.plan || this._compiled;
        const periodMs = compiled
            ? compiled.graphNames.length
                ? compiled.graphPeriodMs
                : SIDEBAR_INTERVAL_MS
            : this.options.intervalMs || 100;
        const graphHz = this.samplingEnabled && compiled?.graphNames.length ? this._graphHz : 0;
        const sidebarHz = this.samplingEnabled && compiled?.sidebarNames.length ? Math.min(20, this._sidebarHz) : 0;
        return {
            backend: "xrdap",
            canWrite: this.canWrite,
            unlimited,
            unlimitedActive,
            unlimitedSuppressedReason: null,
            limitedBy: unlimitedActive ? (this._hostHold ? "host" : "probe") : null,
            hostHoldMs: 0,
            consumers: compiled
                ? {
                      graphHz,
                      sidebarHz,
                      graphTargetHz: unlimitedActive ? null : 1000 / (this._plan?.graphIntervalMs || 1000 / 30),
                      sidebarTargetHz: 20,
                      unlimited: unlimitedActive
                  }
                : undefined,
            targetIntervalMs: periodMs,
            effectiveIntervalMs: unlimitedActive ? 0 : periodMs,
            actualHz: compiled?.graphNames.length ? graphHz : sidebarHz,
            bytesPerSecond: this.samplingEnabled ? this._bytesPerSecond : 0,
            p95DurationMs: 0,
            missedDeadlines: this._missedDeadlines,
            pauseReason: this.stopped ? "stopped" : this._pauseReason,
            adapterSpeedKhz: Math.round(this.clockHz / 1000),
            baseAdapterSpeedKhz: Math.round(this.clockHz / 1000),
            adaptiveSpeed: null,
            recoveringSampling: this.recoveringReads,
            xrdapFrameHz: this.samplingEnabled ? this._frameHz : 0,
            xrdapFailedReads: this._failedReads,
            xrdapReadRecovery: this._readRecovery,
            xrdapClockFallback: this.clockFallback,
            xrdapDroppedFrames: this._lastDropped,
            xrdapSkippedTicks: this._lastSkipped,
            xrdapFailedValues: this._lastFailedValues,
            xrdapBacklogBytes: this._backlogBytes,
            xrdapRingBytes: this._ringBytes,
            xrdapMaxItems: this._maxReadItems,
            xrdapOverflowCount: compiled
                ? compiled.hostItems.filter(
                      (item) => !item.runtimeLayout && !item.runtimeExpanded && !item.runtimeSeparateRead
                  ).length
                : 0
        };
    }

    async start() {
        if (!isXrDapMemoryAp(this.memoryAp))
            throw Object.assign(new Error("The target memory access port is unknown"), {
                code: "XRDAP_UNSUPPORTED_TARGET"
            });
        if (!this.native?.available) {
            throw Object.assign(new Error(this.native?.reason || "xrdap-ffi native library unavailable"), {
                code: "XRDAP_NATIVE_UNAVAILABLE"
            });
        }
        return this._enqueue(async () => {
            if (this.stopped) return false;
            const handle = await this.native.open(this.spec, this.options.openTimeoutMs || 2500);
            this._handle = handle;
            try {
                await this.native.connectSwd(handle, this.clockHz);
                const info = await this.native.info(handle);
                this._supportsSampling = (info.features & CAP_SAMPLE) !== 0;
                if (
                    info.version !== 2 ||
                    !Number.isInteger(info.maxItems) ||
                    info.maxItems < 1 ||
                    (this.samplingEnabled && !this._supportsSampling)
                ) {
                    throw Object.assign(new Error("Probe does not support the requested XRDAP v2 operation"), {
                        code: "XRDAP_UNSUPPORTED_FIRMWARE"
                    });
                }
                this._maxReadItems = Math.min(info.maxItems, MAX_XRDAP_ITEMS);
                this._maxReadWidth = (info.features & CAP_8_BYTE) === 0 ? 4 : 8;
                this._ringBytes = info.ringBytes;
                await this._checkTargetIdentity(handle);
                this._writeSupported =
                    (info.features & CAP_WRITE) !== 0 && typeof this.native.writeStatic === "function";
                this._compileSamplingPlan();
                if (this.samplingEnabled && this._compiled) await this._startSamplingLocked();
                if (this.stopped) return false;
                this.handlers.onConnectionConfirmed?.();
                return true;
            } catch (error) {
                this.connectionFailed = true;
                await this._closeHandle();
                throw error;
            }
        });
    }

    async _checkTargetIdentity(handle) {
        const reads = identityReads(this.target);
        if (!reads.length) return;
        const reqItems = [];
        const fieldRanges = [];
        for (const [field, address, words] of reads) {
            const start = reqItems.length;
            for (let w = 0; w < words; w++) {
                reqItems.push({ ap: this.memoryAp, id: reqItems.length, size: 4, addr: (address + w * 4) >>> 0 });
            }
            fieldRanges.push({ field, start, words });
        }
        const results = [];
        for (let offset = 0; offset < reqItems.length; offset += this._maxReadItems) {
            results.push(
                ...(await this.native.readStatic(handle, reqItems.slice(offset, offset + this._maxReadItems)))
            );
        }
        const identity = { cpuid: "", idcode: "", uid: "" };
        for (const { field, start, words } of fieldRanges) {
            const slice = results.slice(start, start + words);
            if (slice.length === words && slice.every((r) => r.status === 0)) {
                identity[field] = slice.map((r) => formatIdentityWord(r.value)).join("");
            }
        }
        if (this.targetCheck && typeof this.handlers.onTargetIdentity === "function") {
            this.handlers.onTargetIdentity(this.targetCheck.checkId, identity);
        }
        if (this.targetCheck?.expected && !sameTarget(this.targetCheck.expected, identity, this.target)) {
            const expected = this.targetCheck.expected;
            const mismatchField =
                ["cpuid", "idcode", "uid"].find(
                    (f) => expected[f] && identity[f] && expected[f].toUpperCase() !== identity[f].toUpperCase()
                ) || "cpuid";
            throw targetMismatchError(this.targetCheck, identity, mismatchField);
        }
        this.identity = identity;
    }

    async _reconfigureSampling() {
        return this._enqueue(async () => {
            if (!this._handle || this.stopped || this.connectionFailed) return;
            if (
                this.samplingEnabled &&
                [this._subscription, this._hostPolling].some(
                    (entry) => entry && entry.plan === this._compiled && entry.delivery === this._delivery
                )
            )
                return;
            this._cancelPollTimer();
            this._cancelHostPoll();
            if (this._subscription) {
                await this._stopAndDrainLocked();
            }
            if (this.recoveringReads) this._readRecovery = { ...this._readRecovery, state: "cancelled" };
            if (this.samplingEnabled && this._compiled && !this.stopped) {
                await this._startSamplingLocked();
            }
        }).catch((error) => this._handleSessionFailure(error));
    }

    _subStartFallbackClock(error) {
        if (error?.code !== "XRDAP_STATUS") return 0;
        if (error.command !== SUB_START_COMMAND || error.status !== STATUS_NO_TARGET) return 0;
        return this.clockHz > FALLBACK_CLOCK_HZ ? FALLBACK_CLOCK_HZ : 0;
    }

    async _startSamplingLocked() {
        const plan = this._compiled;
        if (!this._supportsSampling)
            throw Object.assign(new Error("Probe does not support XRDAP hardware sampling"), {
                code: "XRDAP_UNSUPPORTED_FIRMWARE"
            });
        if (plan.items.length) await this._startProbeSamplingLocked();
        if (!plan.hostItems.length || !this._canRestartSubscription(plan)) return;
        const graph = new Set(plan.graphNames);
        const sidebar = new Set(plan.sidebarNames);
        this._hostPolling = {
            plan,
            delivery: this._delivery,
            index: 0,
            watches: plan.hostItems.map((item) => ({
                item,
                graphAt: graph.has(item.name) ? 0 : Infinity,
                sidebarAt: sidebar.has(item.name) ? 0 : Infinity
            }))
        };
        this._scheduleHostPoll(SIDEBAR_INTERVAL_MS);
    }

    _scheduleHostPoll(delayMs) {
        const polling = this._hostPolling;
        if (!polling || !this._canRestartSubscription(polling.plan)) return;
        this._hostPollTimer = this.clock.schedule(() => {
            this._hostPollTimer = null;
            void this._enqueue(() => this._pollHostLocked(polling)).catch((error) => this._handleSessionFailure(error));
        }, delayMs);
    }

    async _pollHostLocked(polling) {
        const { plan, watches } = polling;
        const current = () => this._hostPolling === polling && this._canRestartSubscription(plan);
        if (!current() || !this._handle) return;
        const now = this._nowMs();
        const due = [];
        let total = 0;
        for (let offset = 0; offset < watches.length && due.length < HOST_POLL_ITEMS; offset++) {
            const index = (polling.index + offset) % watches.length;
            const watch = watches[index];
            const graph = now >= watch.graphAt;
            const sidebar = now >= watch.sidebarAt;
            if (!graph && !sidebar) continue;
            if (due.length && total + watch.item.size > HOST_POLL_BYTES) break;
            total += watch.item.size;
            due.push({ index, watch, graph, sidebar });
        }
        if (due.length) {
            polling.index = (due.at(-1).index + 1) % watches.length;
            await this._deliverHostReads(due, polling, now, current);
        }
        if (current()) {
            const next = watches.reduce((time, watch) => Math.min(time, watch.graphAt, watch.sidebarAt), Infinity);
            this._scheduleHostPoll(Math.max(10, next - this._nowMs()));
        }
    }

    async _deliverHostReads(due, { plan, delivery }, now, current) {
        const samples = [];
        const epoch = this.targetEpoch;
        const guard = () => {
            if (!current()) throw Object.assign(new Error("Sampling plan changed"), { code: "LIVE_READ_CANCELLED" });
            this._assertReadCurrent(epoch, now + HOST_POLL_BUDGET_MS);
        };
        const budget = this._runtimeReadBudget(HOST_POLL_BUDGET_MS);
        for (const { watch, graph, sidebar } of due) {
            if (graph) watch.graphAt = now + Math.max(SIDEBAR_INTERVAL_MS, plan.graphPeriodMs);
            if (sidebar) watch.sidebarAt = now + SIDEBAR_INTERVAL_MS;
            const item = watch.item;
            try {
                guard();
                if (item.size > HOST_POLL_BYTES) {
                    throw Object.assign(new Error("Variable exceeds the XR-DAP polling byte budget"), {
                        code: "LIVE_READ_BUDGET_EXCEEDED"
                    });
                }
                const sample = item.runtimeLayout
                    ? await this._readRuntimeObject(item, guard, budget)
                    : (await this._readStaticRanges([item], guard))[0];
                samples.push({ ...sample, graph, sidebar });
            } catch (error) {
                if (!current() || epoch !== this.targetEpoch) return;
                if (!error.code?.startsWith("LIVE_")) throw error;
                samples.push({
                    name: item.name,
                    bytes: null,
                    graph,
                    sidebar,
                    diagnostic: { code: error.code, message: error.message }
                });
            }
        }
        if (!samples.length || !current() || epoch !== this.targetEpoch) return;
        const us = this._hostNowUs();
        const valid = samples.filter((sample) => sample.bytes || sample.runtimeTree);
        const bytes = samples.reduce((sum, sample) => sum + (sample.bytes?.length || 0), 0);
        const subscribedGraph = plan.reads.some((read) => read.graphDiv > 0);
        const subscribedSidebar = plan.reads.some((read) => read.sidebarDiv > 0);
        this._updateThroughput(
            bytes,
            0,
            Number(!subscribedGraph && valid.some((sample) => sample.graph)),
            Number(!subscribedSidebar && valid.some((sample) => sample.sidebar))
        );
        if (this._subscription?.plan === plan) {
            const pending = this._subscription.hostFrames;
            if (pending.length >= MAX_PENDING_HOST_FRAMES) pending.shift();
            pending.push({ us, samples, epoch });
        } else this._deliverFrames([{ t: this._sampleTime(us), samples }], plan, delivery);
    }

    async _startProbeSamplingLocked() {
        if (!this._handle || !this._compiled || this.stopped) return;
        const compiled = this._compiled;
        const delivery = this._delivery;
        this._lastDropped = 0;
        this._lastSkipped = 0;
        this._lastFailedValues = 0;
        this._rateWindow = { startedAt: this._nowMs(), frames: 0, graphFrames: 0, sidebarFrames: 0, bytes: 0 };
        this._frameHz = this._graphHz = this._sidebarHz = this._bytesPerSecond = 0;
        this._allReadsFailedSinceMs = null;
        const startSampling = () => this.native.subStart(this._handle, compiled.periodUs, 0, compiled.items);
        try {
            await startSampling();
        } catch (error) {
            const fallbackClockHz = this._subStartFallbackClock(error);
            if (!fallbackClockHz) throw error;
            if (!this._canRestartSubscription(compiled)) return;
            const fromKhz = Math.round(this.clockHz / 1000);
            this.invalidateTarget();
            this._reconnecting = true;
            try {
                await this.native.connectSwd(this._handle, fallbackClockHz);
                this.clockHz = fallbackClockHz;
                await this._checkTargetIdentity(this._handle);
                if (!this._canRestartSubscription(compiled)) return;
                await startSampling();
            } finally {
                this._reconnecting = false;
            }
            this.clockFallback = { from: fromKhz, to: Math.round(fallbackClockHz / 1000) };
            this.handlers.onStatus?.({
                key: "live.xrdapClockFallback",
                params: this.clockFallback,
                severity: "warning"
            });
        }
        this._subscription = {
            plan: compiled,
            delivery,
            lastTick: null,
            lastRateProbeUs: null,
            lastRateDeliveryMs: this._nowMs(),
            lastT: null,
            lastProbeUs: null,
            fallbackOffsetUs: null,
            hostToProbeDeltaUs: null,
            hostFrames: []
        };
        this._schedulePoll(Math.max(1, Math.min(10, Math.round(compiled.periodUs / 1000))));
    }

    _schedulePoll(delayMs) {
        this._cancelPollTimer();
        if (this.stopped || !this.samplingEnabled || !this._subscription || !this._handle) return;
        this._pollTimer = this.clock.schedule(() => {
            this._pollTimer = null;
            void this._enqueue(() => this._pollOnceLocked()).catch((error) => this._handleSessionFailure(error));
        }, delayMs);
    }

    async _pollOnceLocked() {
        const subscription = this._subscription;
        if (this.stopped || !this.samplingEnabled || !subscription || !this._handle) return;
        const meta = await this.native.subPoll(this._handle, this._pollBuffer);
        if (this._discardPending) return;
        const { hasData, persistentFailure } = this._emitPollResult(meta, subscription);
        const stoppedOnProbe = !meta.samplingOnProbe && meta.pendingFrames === 0 && meta.remainingBytes === 0;
        if (stoppedOnProbe) this._subscription = null;
        if (this.stopped || !this.samplingEnabled || this._compiled !== subscription.plan) return;

        if (this._readRecovery?.state === "verifying") {
            if (hasData) {
                this._readRecovery = { ...this._readRecovery, state: "recovered" };
                this.handlers.onStatus?.({ key: "sb.sampling" });
            } else if (stoppedOnProbe || this._nowMs() >= this._verifyReadsByMs) {
                throw this._readFailureError();
            }
        }
        if (stoppedOnProbe)
            throw Object.assign(new Error("The XR-DAP probe stopped sampling"), {
                code: "XRDAP_SAMPLING_STOPPED",
                i18nKey: "live.xrdapProbeStopped",
                retryable: true
            });
        if (meta.samplingOnProbe && persistentFailure) {
            if (this._readRecovery && this._readRecovery.state !== "cancelled") throw this._readFailureError();
            await this._restartAfterReadFailuresLocked(subscription.plan);
            return;
        }
        const nextDelay = meta.pendingFrames > 0 || meta.remainingBytes > 0 ? 0 : Math.max(1, meta.suggestedWaitMs);
        this._schedulePoll(nextDelay);
    }

    _nowMs() {
        return this.clock.monotonicMs?.() ?? this.clock.now();
    }

    _readFailureError() {
        return Object.assign(new Error("XR-DAP sampling still has no successful reads after restarting"), {
            code: "XRDAP_SAMPLE_READ_FAILED",
            i18nKey: "live.xrdapReadFailed",
            retryable: true
        });
    }

    async _restartAfterReadFailuresLocked(plan) {
        this._readRecovery = { state: "restarting", staticRead: null };
        this.handlers.onStatus?.({ key: "live.xrdapReadRecovering", severity: "warning" });
        await this._stopAndDrainLocked();
        if (!this._canRestartSubscription(plan)) return;

        // Capture READ status before reconnecting, while the failed subscription's SWD state is still available.
        try {
            const results = await this.native.readStatic(this._handle, plan.items);
            this._readRecovery.staticRead = results.map((result, index) => ({
                name: plan.items[index].name,
                address: plan.items[index].addr,
                status: result.status
            }));
        } catch (error) {
            this._readRecovery.staticRead = { code: error.code, command: error.command, status: error.status };
        }
        if (!this._canRestartSubscription(plan)) return;

        this.invalidateTarget();
        await this.native.connectSwd(this._handle, this.clockHz);
        if (!this._canRestartSubscription(plan)) return;
        await this._checkTargetIdentity(this._handle);
        if (!this._canRestartSubscription(plan)) return;
        await this._startProbeSamplingLocked();
        if (!this._canRestartSubscription(plan)) return;
        this._readRecovery = { ...this._readRecovery, state: "verifying" };
        this._verifyReadsByMs = this._nowMs() + READ_FAILURE_WINDOW_MS;
    }

    _canRestartSubscription(plan) {
        return !this.stopped && this.samplingEnabled && this._compiled === plan;
    }

    _emitPollResult(meta, subscription) {
        const { plan, delivery } = subscription;
        this._ringBytes = meta.ringBytes;
        this._backlogBytes = meta.remainingBytes;
        if (meta.skipped > this._lastSkipped) {
            this._missedDeadlines += meta.skipped - this._lastSkipped;
        }
        this._lastSkipped = meta.skipped;

        const frames = decodePackedFrames(this._pollBuffer, meta.writtenFrames, plan.items);
        const frameTimestamps = this._resolveFrameTimestamps(frames, meta, subscription);
        const dropDelta = meta.dropped > this._lastDropped ? meta.dropped - this._lastDropped : 0;
        this._lastDropped = meta.dropped;
        this._lastFailedValues = Number(meta.failedValues) || 0;

        let outFrames = [];
        let graphFrames = 0;
        let sidebarFrames = 0;
        let frameBytes = 10 * frames.length;
        let persistentFailure = false;
        let drops = dropDelta;
        const hostTimestampUs = (us) =>
            subscription.hostToProbeDeltaUs === null ? us : us - subscription.hostToProbeDeltaUs;
        const mergeHostFrames = (before = null) => {
            const pending = subscription.hostFrames;
            while (pending.length && (before === null || hostTimestampUs(pending[0].us) <= before)) {
                const { us, samples, epoch } = pending.shift();
                if (epoch === this.targetEpoch) outFrames.push({ t: this._sampleTime(hostTimestampUs(us)), samples });
            }
        };
        const hasSequenceGap =
            drops &&
            frames.some((frame, index) => {
                const previous = index > 0 ? frames[index - 1].tick : subscription.lastTick;
                return previous !== null && hasMissingTick(plan.reads, previous, frame.tick);
            });
        if (drops && !hasSequenceGap) {
            const t = frameTimestamps.length ? Number(frameTimestamps[0]) / 1000 : this.clock.now();
            this.handlers.onSampleGap?.(
                { startT: t, endT: t, reason: "probe_ring_overflow", droppedFrames: drops },
                delivery
            );
            drops = 0;
        }
        for (let frameIndex = 0; frameIndex < frames.length; frameIndex++) {
            const frame = frames[frameIndex];
            const frameUs = frameTimestamps[frameIndex];
            const samples = decodeSubscriptionValues(frame, plan.reads);
            let reads = 0;
            let failed = 0;
            let bytes = 10;
            for (const [index, read] of frame.values.entries()) {
                if (read) {
                    reads++;
                    frameBytes += plan.items[index].size;
                    bytes += plan.items[index].size;
                    if (read.failed) failed++;
                }
            }
            const graphFrame = Number(samples.some((sample) => sample.graph && !sample.failed));
            const sidebarFrame = Number(samples.some((sample) => sample.sidebar && !sample.failed));
            graphFrames += graphFrame;
            sidebarFrames += sidebarFrame;
            if (!plan.hostItems.length) {
                // Measure acquired frames on the probe clock, not on bursty USB delivery.
                // A clock reset starts a fresh window rather than mixing unrelated epochs.
                const now = Number(frame.probeUs) / 1000;
                if (subscription.lastRateProbeUs === null || frame.probeUs < subscription.lastRateProbeUs) {
                    this._rateWindow = { startedAt: now, frames: 0, graphFrames: 0, sidebarFrames: 0, bytes: 0 };
                    this._frameHz = this._graphHz = this._sidebarHz = this._bytesPerSecond = 0;
                } else this._updateThroughput(bytes, 1, graphFrame, sidebarFrame, now);
                subscription.lastRateProbeUs = frame.probeUs;
            }
            this._failedReads += failed;
            persistentFailure = this._trackReadFailures(Number(frame.probeUs) / 1000, failed > 0 && failed === reads);

            mergeHostFrames(frameUs);
            const t = this._sampleTime(frameUs);
            if (subscription.lastTick !== null && hasMissingTick(plan.reads, subscription.lastTick, frame.tick)) {
                this._deliverFrames(outFrames, plan, delivery);
                outFrames = [];
                this.handlers.onSampleGap?.(
                    {
                        startT: subscription.lastT ?? t,
                        endT: t,
                        reason: drops ? "probe_ring_overflow" : "probe_missing_ticks",
                        ...(drops ? { droppedFrames: drops } : {})
                    },
                    delivery
                );
                drops = 0;
            }
            subscription.lastTick = frame.tick;
            subscription.lastT = t;
            if (samples.length) outFrames.push({ t, samples });
        }
        if (!meta.pendingFrames && !meta.remainingBytes) mergeHostFrames();
        if (plan.hostItems.length) this._updateThroughput(frameBytes, frames.length, graphFrames, sidebarFrames);
        else if (frames.length) subscription.lastRateDeliveryMs = this._nowMs();
        else if (
            this._nowMs() - subscription.lastRateDeliveryMs >=
            Math.max(1000, plan.graphPeriodMs * 2, (plan.periodUs / 1000) * 2)
        ) {
            // A stalled stream must not report the last healthy acquisition rate forever.
            subscription.lastRateProbeUs = null;
            this._frameHz = this._graphHz = this._sidebarHz = this._bytesPerSecond = 0;
        }
        this._deliverFrames(outFrames, plan, delivery);
        return { hasData: graphFrames > 0 || sidebarFrames > 0, persistentFailure };
    }

    _hostNowUs() {
        return BigInt(Math.round((this.clock.sampleNow?.() ?? this.clock.now()) * 1000));
    }

    _resolveFrameTimestamps(frames, meta, subscription) {
        if (!frames.length) return [];
        const useFallback = meta.clockValid === false || frames.some((frame) => frame.hostUnixUs < 0n);
        const caughtUp = !meta.pendingFrames && !meta.remainingBytes;
        const pollHostUs = useFallback || caughtUp || subscription.hostToProbeDeltaUs === null ? this._hostNowUs() : 0n;
        if (useFallback) {
            const lastFrame = frames[frames.length - 1];
            const needsAnchor =
                subscription.fallbackOffsetUs === null ||
                (subscription.lastProbeUs !== null && frames[0].probeUs < subscription.lastProbeUs) ||
                (caughtUp && pollHostUs - (lastFrame.probeUs + subscription.fallbackOffsetUs) > 250_000n);
            if (needsAnchor) subscription.fallbackOffsetUs = pollHostUs - lastFrame.probeUs;
            const timestamps = frames.map((frame) => {
                if (subscription.lastProbeUs !== null && frame.probeUs < subscription.lastProbeUs) {
                    subscription.fallbackOffsetUs = pollHostUs - frame.probeUs;
                }
                subscription.lastProbeUs = frame.probeUs;
                return frame.probeUs + subscription.fallbackOffsetUs;
            });
            subscription.hostToProbeDeltaUs = 0n;
            return timestamps;
        }
        subscription.fallbackOffsetUs = null;
        subscription.lastProbeUs = frames[frames.length - 1].probeUs;
        const timestamps = frames.map((frame) => frame.hostUnixUs);
        if (caughtUp || subscription.hostToProbeDeltaUs === null) {
            subscription.hostToProbeDeltaUs = pollHostUs - timestamps[timestamps.length - 1];
        }
        return timestamps;
    }

    _sampleTime(rawUs) {
        const last = this._lastDeliveredUs;
        this._lastDeliveredUs = last === null || rawUs > last ? rawUs : last + 1n;
        return Number(this._lastDeliveredUs) / 1000;
    }

    _deliverFrames(frames, { graphNames, sidebarNames }, delivery) {
        if (!frames.length) return;
        if (this.handlers.onSampleFrames) {
            this.handlers.onSampleFrames(frames, { graphNames, sidebarNames }, delivery);
            return;
        }
        for (const { t, samples } of frames) {
            this.handlers.onSample?.(
                samples,
                t,
                {
                    graphNames: samples.filter((sample) => sample.graph).map((sample) => sample.name),
                    sidebarNames: samples.filter((sample) => sample.sidebar).map((sample) => sample.name)
                },
                delivery
            );
        }
    }

    _trackReadFailures(probeMs, allFailed) {
        if (!allFailed) {
            this._allReadsFailedSinceMs = null;
            return false;
        }
        if (this._allReadsFailedSinceMs === null || probeMs < this._allReadsFailedSinceMs)
            this._allReadsFailedSinceMs = probeMs;
        return probeMs - this._allReadsFailedSinceMs >= READ_FAILURE_WINDOW_MS;
    }

    _updateThroughput(frameBytes, frames, graphFrames, sidebarFrames, now = this._nowMs()) {
        const window = this._rateWindow;
        window.frames += frames;
        window.bytes += frameBytes;
        window.graphFrames += graphFrames;
        window.sidebarFrames += sidebarFrames;
        const elapsedMs = now - window.startedAt;
        if (elapsedMs >= 250) {
            this._frameHz = (window.frames * 1000) / elapsedMs;
            this._graphHz = (window.graphFrames * 1000) / elapsedMs;
            this._sidebarHz = (window.sidebarFrames * 1000) / elapsedMs;
            this._bytesPerSecond = Math.round((window.bytes * 1000) / elapsedMs);
            if (elapsedMs >= 1000) {
                this._rateWindow = { startedAt: now, frames: 0, graphFrames: 0, sidebarFrames: 0, bytes: 0 };
            }
        }
    }

    async _stopAndDrainLocked() {
        const subscription = this._subscription;
        if (!this._handle || !subscription) return;
        await this.native.subStop(this._handle);
        for (let i = 0; !this._discardPending && i < MAX_DRAIN_ITERATIONS; i++) {
            const meta = await this.native.subPoll(this._handle, this._pollBuffer);
            if (this._discardPending) break;
            this._emitPollResult(meta, subscription);
            if (meta.pendingFrames === 0 && meta.remainingBytes === 0 && !meta.samplingOnProbe) break;
        }
        this._subscription = null;
    }

    _handleSessionFailure(error) {
        if (this.stopped || this.connectionFailed) return;
        if (this.recoveringReads || error.code === "XRDAP_SAMPLE_READ_FAILED") {
            this._readRecovery = { ...this._readRecovery, state: "failed" };
            error.i18nKey ||= "live.xrdapReadFailed";
            error.details = {
                ...error.details,
                xrdapFailedReads: this._failedReads,
                xrdapReadRecovery: this._readRecovery
            };
        }
        this.connectionFailed = true;
        this._pollFailureLocked = true;
        this.samplingEnabled = false;
        this._cancelPollTimer();
        this._cancelHostPoll();
        this.handlers.onDisconnect?.(error);
    }

    async _readStaticRanges(items, guard) {
        const samples = items.map(({ name, size }) => ({ name, bytes: Buffer.alloc(size) }));
        let batch = [];
        const flush = async () => {
            guard();
            const values = await this.native.readStatic(this._handle, batch);
            guard();
            for (const [i, { size, offset, itemIndex }] of batch.entries()) {
                const bytes = staticReadBytes(values[i], size);
                if (!bytes) samples[itemIndex].bytes = null;
                else if (samples[itemIndex].bytes) bytes.copy(samples[itemIndex].bytes, offset);
            }
            batch = [];
        };
        for (const [itemIndex, { address, size }] of items.entries()) {
            for (const chunk of alignedReadChunks(address, size, this.memoryAp, this._maxReadWidth)) {
                batch.push({ ...chunk, id: batch.length, itemIndex });
                if (batch.length === this._maxReadItems) await flush();
            }
        }
        if (batch.length) await flush();
        return samples;
    }

    async readOnce(items = [], timeoutMs = 2500) {
        if (!Array.isArray(items) || !items.length) return [];
        const epoch = this.targetEpoch;
        const deadline = this._nowMs() + timeoutMs;
        const guard = () => this._assertReadCurrent(epoch, deadline);
        return this._enqueue(async () => {
            guard();
            let total = 0;
            for (const item of items) {
                if (
                    !item?.name ||
                    !Number.isSafeInteger(item.address) ||
                    !Number.isSafeInteger(item.size) ||
                    item.size < 1 ||
                    item.address < 0 ||
                    item.address + item.size > 0x100000000
                )
                    throw Object.assign(new Error("Invalid XR-DAP read range"), { code: "XRDAP_UNSUPPORTED_ITEM" });
                total += item.size;
            }
            if (total > MAX_COMPOSITE_BYTES)
                throw Object.assign(new Error("XR-DAP read exceeds the byte budget"), {
                    code: "LIVE_READ_BUDGET_EXCEEDED"
                });
            const t = this.clock.now();
            const fixed = await this._readStaticRanges(
                items.filter((item) => !item.runtimeLayout),
                guard
            );
            const budget = this._runtimeReadBudget(timeoutMs, t);
            let fixedIndex = 0;
            const samples = [];
            for (const item of items) {
                if (!item.runtimeLayout) {
                    samples.push({ ...fixed[fixedIndex++], t });
                    continue;
                }
                try {
                    samples.push({ ...(await this._readRuntimeObject(item, guard, budget)), t });
                } catch (error) {
                    guard();
                    if (!error.code?.startsWith("LIVE_")) throw error;
                    samples.push({
                        name: item.name,
                        bytes: null,
                        t,
                        diagnostic: { code: error.code, message: error.message, ...error.details }
                    });
                }
            }
            guard();
            return samples;
        });
    }

    _assertReadCurrent(epoch, deadline) {
        if (!this._handle || this.stopped || this.connectionFailed || this.targetEpoch !== epoch)
            throw Object.assign(new Error("XR-DAP target changed during the read"), { code: "DEBUG_STATE_CHANGED" });
        if (this._nowMs() > deadline)
            throw Object.assign(new Error("XR-DAP read exceeded its time budget"), {
                code: "LIVE_READ_BUDGET_EXCEEDED"
            });
    }

    _nativeMemory(epoch, timeoutMs) {
        const deadline = this._nowMs() + timeoutMs;
        const check = () => this._assertReadCurrent(epoch, deadline);
        const write = async (address, bytes) => {
            const item = { address, size: bytes.length, bytes };
            for (const batch of writeBatches([item], this.memoryAp, this._maxReadItems, this._maxReadWidth, false)) {
                check();
                if (!this.canWrite)
                    throw Object.assign(new Error("XR-DAP writes are unavailable"), {
                        code: "XRDAP_WRITE_UNAVAILABLE"
                    });
                const results = await this.native.writeStatic(this._handle, batch);
                if (batch.some((_, index) => results[index]?.status !== 0))
                    throw Object.assign(new Error("XR-DAP memory write was not acknowledged"), {
                        code: "XRDAP_WRITE_FAILED",
                        details: { resultUnknown: true }
                    });
                check();
            }
        };
        return {
            epoch,
            clock: this.clock,
            forCleanup: () => this._nativeMemory(epoch, 800),
            check,
            read: async (address, size) => {
                check();
                const [{ bytes }] = await this._readStaticRanges([{ address, size }], check);
                if (!bytes)
                    throw Object.assign(new Error("XR-DAP memory read failed"), {
                        code: "XRDAP_ITEM",
                        details: { address, size }
                    });
                return bytes;
            },
            write,
            writeWord: async (address, value) => {
                const bytes = Buffer.alloc(4);
                bytes.writeUInt32LE(value >>> 0);
                await write(address, bytes);
            }
        };
    }

    async rttControl(request) {
        if (request?.operation === "stop") return {};
        const epoch = request?.expectedTargetEpoch ?? this.targetEpoch;
        return this._enqueue(() => {
            const memory = this._nativeMemory(epoch, MAX_TARGET_TRANSACTION_MS);
            memory.check();
            return transactXrDapRtt(request, memory);
        });
    }

    readChipInfo() {
        const epoch = this.targetEpoch;
        return this._enqueue(() =>
            readChipInfo(this._nativeMemory(epoch, 2500), {
                target: this.target,
                clockHz: this.clockHz,
                canWrite: this.canWrite,
                probeName: "XR-DAP"
            })
        );
    }

    readFaultInfo() {
        const epoch = this.targetEpoch;
        return this._enqueue(() =>
            readFaultInfo(this._nativeMemory(epoch, 2500), this.canWrite, { probeLabel: "XR-DAP" })
        );
    }

    controlTarget(action) {
        const epoch = this.targetEpoch;
        return this._enqueue(async () => {
            try {
                return await controlCortexM(this._nativeMemory(epoch, 2500), action);
            } finally {
                this.invalidateTarget();
            }
        });
    }

    _runtimeReadBudget(timeoutMs, startedAt = this.clock.now()) {
        return { bytes: 0, commands: 0, deadline: startedAt + Math.min(MAX_DEBUG_CYCLE_MS, timeoutMs) };
    }

    async _readRuntimeObject(item, guard, budget) {
        const read = async (address, size) => (await this._readStaticRanges([{ address, size }], guard))[0].bytes;
        const reader = new RuntimeObjectReader(item, read, guard, budget, { clock: this.clock });
        return { name: item.name, runtimeTree: await reader.sample() };
    }

    async writeAndVerify(items = [], timeoutMs = 5000, preconditions = [], expectedTargetEpoch, sidebarGuard) {
        if (!Array.isArray(items) || !items.length) return { before: [], after: [], halted: false };
        const plan = validateXrDapWriteItems(items);
        validateWritePreconditions(preconditions, items);
        const requestEpoch = expectedTargetEpoch ?? this.targetEpoch;
        const deadline = this._nowMs() + timeoutMs;
        return this._enqueue(async () => {
            const handle = this._handle;
            const progress = plan.map(({ name, size }) => ({
                name,
                remaining: size,
                state: "notWritten",
                failed: false
            }));
            const writtenCount = () => progress.filter((item) => item.state === "written").length;
            const assertCurrent = () => {
                if (!handle || handle !== this._handle || this.stopped || requestEpoch !== this.targetEpoch)
                    throw Object.assign(new Error("XR-DAP write plan belongs to an old target generation"), {
                        code: "WRITE_TARGET_CHANGED"
                    });
                assertSidebarWriteCurrent(sidebarGuard);
                if (!this.canWrite)
                    throw Object.assign(new Error("XR-DAP variable writes are unavailable"), {
                        code: "XRDAP_WRITE_UNAVAILABLE"
                    });
                if (this._nowMs() > deadline)
                    throw Object.assign(new Error("XR-DAP write transaction exceeded its time budget"), {
                        code: "LIVE_WRITE_BUDGET_EXCEEDED"
                    });
            };
            const verify = async () => {
                assertCurrent();
                await verifyWritePreconditions(
                    preconditions,
                    async (address, size) =>
                        (await this._readStaticRanges([{ address, size }], assertCurrent))[0].bytes,
                    writtenCount()
                );
                assertCurrent();
            };
            const readSamples = async () => {
                const t = this.clock.now();
                return (await this._readStaticRanges(plan, assertCurrent)).map((sample) => ({ ...sample, t }));
            };
            try {
                assertCurrent();
                if (preconditions.length) await verify();
                const before = await readSamples();
                if (before.some(({ bytes }) => !bytes))
                    throw Object.assign(new Error("Could not read all XR-DAP variables before writing"), {
                        code: "XRDAP_WRITE_FAILED"
                    });
                for (const batch of writeBatches(
                    plan,
                    this.memoryAp,
                    this._maxReadItems,
                    this._maxReadWidth,
                    preconditions.length > 0
                )) {
                    if (preconditions.length) await verify();
                    assertCurrent();
                    for (const { index } of batch) progress[index].state = "unknown";
                    const result = await this.native.writeStatic(handle, batch);
                    // The firmware may continue the packet after a failed entry.
                    const failed = batch.findIndex((_, index) => result[index]?.status !== 0);
                    for (const [position, { index, size }] of batch.entries()) {
                        const item = progress[index];
                        if (result[position]?.status === 0) item.remaining -= size;
                        else item.failed = true;
                        if (!item.failed && item.remaining === 0) item.state = "written";
                    }
                    if (failed !== -1)
                        throw Object.assign(
                            new Error(`XR-DAP write did not confirm ${plan[batch[failed].index].name}`),
                            {
                                code: "XRDAP_WRITE_FAILED",
                                details: { status: result[failed]?.status }
                            }
                        );
                }
                assertCurrent();
                const after = await readSamples();
                if (preconditions.length) await verify();
                assertCurrent();
                return { before, after, halted: false };
            } catch (error) {
                const writtenItems = writtenCount();
                const resultUnknown = progress.some((item) => item.state === "unknown");
                error.retryable = false;
                error.details = {
                    ...error.details,
                    written: writtenItems > 0 ? true : resultUnknown ? null : false,
                    writtenItems,
                    totalItems: plan.length,
                    resultUnknown,
                    results: progress.map(({ name, state }) => ({ name, state })),
                    verified: false
                };
                throw error;
            }
        });
    }

    async peripheralTransaction(request, timeoutMs = 5000) {
        const { reads, writes, endian } = validatePeripheralRequest(request);
        if (endian !== "little")
            throw Object.assign(new Error("XR-DAP peripheral access requires a little-endian target"), {
                code: "PERIPHERAL_ACCESS_UNSUPPORTED"
            });
        const epoch = request.expectedTargetEpoch ?? this.targetEpoch;
        const deadline = this._nowMs() + Math.min(Math.max(Number(timeoutMs) || 5000, 1), 5000);
        return this._enqueue(async () => {
            const check = () => this._assertReadCurrent(epoch, deadline);
            const readRegisters = async (items) => {
                check();
                const results = await this.native.readStatic(
                    this._handle,
                    items.map(({ size, address }, id) => ({ ap: this.memoryAp, size, addr: address, id }))
                );
                check();
                return items.map(({ size, address }, index) => {
                    const bytes = staticReadBytes(results[index], size);
                    if (!bytes)
                        throw Object.assign(new Error(`XR-DAP peripheral read failed at 0x${address.toString(16)}`), {
                            code: "XRDAP_ITEM",
                            details: { address, status: results[index]?.status }
                        });
                    return Array.from(bytes);
                });
            };
            const output = { reads: [], writes: [] };
            let attempted = null;
            let acknowledged = false;
            try {
                check();
                if (writes.length && !this.canWrite)
                    throw Object.assign(new Error("The XR-DAP probe does not support peripheral writes"), {
                        code: "PERIPHERAL_ACCESS_UNSUPPORTED"
                    });
                for (let offset = 0; offset < reads.length; offset += this._maxReadItems) {
                    output.reads.push(...(await readRegisters(reads.slice(offset, offset + this._maxReadItems))));
                }
                for (const item of writes) {
                    const [before] = await readRegisters([item]);
                    if (before.some((byte, index) => byte !== item.expected[index]))
                        throw Object.assign(new Error("Peripheral register changed before writing"), {
                            code: "PERIPHERAL_VALUE_CHANGED"
                        });
                    check();
                    attempted = item.address;
                    acknowledged = false;
                    const [result] = await this.native.writeStatic(this._handle, [
                        {
                            ap: this.memoryAp,
                            addr: item.address,
                            size: item.size,
                            bytes: Buffer.from(item.bytes)
                        }
                    ]);
                    if (result?.status !== 0)
                        throw Object.assign(new Error("XR-DAP peripheral write was not acknowledged"), {
                            code: "XRDAP_WRITE_FAILED",
                            details: { status: result?.status }
                        });
                    acknowledged = true;
                    const write = { bytesWritten: item.size };
                    output.writes.push(write);
                    check();
                    try {
                        [write.readBack] = await readRegisters([item]);
                    } catch (error) {
                        check();
                        write.readBackError = error.message;
                    }
                    attempted = null;
                    acknowledged = false;
                }
                return output;
            } catch (error) {
                error.retryable = false;
                error.details = {
                    ...error.details,
                    completed: output.writes,
                    attempted,
                    writeAcknowledged: acknowledged,
                    resultUnknown: attempted !== null && !acknowledged
                };
                throw error;
            }
        });
    }

    async _closeHandle() {
        const handle = this._handle;
        this._handle = null;
        if (handle) {
            try {
                await this.native.close(handle);
            } catch {
                this._closeFailed = true;
            }
        }
        return !this._closeFailed;
    }

    async waitForIdle() {
        await this._queue;
        return true;
    }

    async waitForExit() {
        return true;
    }

    async stop({ discardPending = false } = {}) {
        this.stopped = true;
        this._discardPending ||= discardPending;
        this.samplingEnabled = false;
        if (this.recoveringReads) this._readRecovery = { ...this._readRecovery, state: "cancelled" };
        this._cancelPollTimer();
        this._cancelHostPoll();
        return this._enqueue(async () => {
            try {
                if (this._subscription) {
                    await this._stopAndDrainLocked();
                }
            } finally {
                await this._closeHandle();
            }
            return !this._closeFailed;
        });
    }
}

module.exports = { XrDapSamplingSession };
