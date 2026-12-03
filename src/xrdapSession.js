"use strict";

const { SYSTEM_CLOCK } = require("./samplingClock");
const { getXrDapNative, decodePackedFrames } = require("./xrdapNative");
const { alignedReadChunks, compileXrDapPlan, isXrDapMemoryAp, MAX_XRDAP_ITEMS } = require("./xrdapPlan");
const { MAX_COMPOSITE_BYTES } = require("./dwarf/layoutLimits");
const { MAX_DEBUG_CYCLE_MS } = require("./liveWatchReadPlan");
const { RuntimeObjectReader } = require("./services/runtimeObjectReader");
const { SIDEBAR_INTERVAL_MS } = require("./services/multiRatePlan");
const { normalizePeripheralTransaction } = require("./memoryWrite");
const { sameTarget, targetMismatchError } = require("./chip/targetIdentity");
const { CPUID_ADDR, idcodeBaseForTarget, uidBaseForTarget } = require("./chip/rules");
const { validateWritePreconditions, verifyWritePreconditions } = require("./writePreconditions");
const { assertSidebarWriteCurrent } = require("./writeAccess");

function identityReads(target) {
    return [
        ["cpuid", CPUID_ADDR, 1],
        ["idcode", idcodeBaseForTarget(target), 1],
        ["uid", uidBaseForTarget(target), 3]
    ].filter(([, address]) => address);
}

const CAP_WRITE = 1 << 1;
const CAP_SAMPLE = 1 << 2;
const POLL_BUFFER_BYTES = 64 * 1024;
const MAX_DRAIN_ITERATIONS = 128;
const READ_FAILURE_WINDOW_MS = 1500;
// SUB_START (0x83) returns 0x04 when the probe cannot read the AP's CSW. A clock above the
// probe's stable range is the usual cause, so retry once at the xrdap host default.
const SUB_START_COMMAND = 0x83;
const STATUS_NO_TARGET = 0x04;
const FALLBACK_CLOCK_HZ = 4_000_000;
const ALLOWED_SCALAR_BYTES = new Set([1, 2, 4, 8]);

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

function reassembleFrameSamples(values, compositeSpans) {
    if (!compositeSpans.length) return values;
    const samples = values.slice();
    for (const { name, size, first, end } of compositeSpans) {
        const chunks = values.slice(first, end);
        if (!chunks.some(Boolean)) continue; // A sidebar-only object may not be due on this tick.
        const failed = !chunks.every((chunk) => chunk?.bytes);
        samples[first] = {
            name,
            bytes: failed
                ? null
                : Buffer.concat(
                      chunks.map((chunk) => chunk.bytes),
                      size
                  ),
            failed
        };
        samples.fill(null, first + 1, end);
    }
    return samples;
}

function validateXrDapWriteItems(items, ap) {
    return items.map((item, idx) => {
        const addr = item?.address;
        const bytes = item?.bytes ? Buffer.from(item.bytes) : null;
        const size = bytes ? bytes.length : 0;
        const align = size === 8 ? 4 : size;
        if (
            !item?.name ||
            !Number.isInteger(addr) ||
            addr < 0 ||
            addr + size > 0x100000000 ||
            !ALLOWED_SCALAR_BYTES.has(size) ||
            addr % align !== 0
        ) {
            throw Object.assign(new Error(`Unsupported XRDAP write item: ${item?.name || idx}`), {
                code: "XRDAP_UNSUPPORTED_WRITE_ITEM"
            });
        }
        return { name: item.name, ap, id: idx, size, addr: addr >>> 0, bytes };
    });
}

function formatIdentityWord(value, words = 1) {
    return (value >>> 0)
        .toString(16)
        .toUpperCase()
        .padStart(words * 8, "0");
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
        this._pollBuffer = Buffer.allocUnsafe(POLL_BUFFER_BYTES);
        this._plan = null;
        this._compiled = null;
        this._subscription = null;
        this._lastDeliveredUs = null;
        this._lastSidebarT = -Infinity;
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

    setWatch(items, ramSectionRanges = [], delivery) {
        this.setSamplingPlan({ sidebarItems: items || [], ramSectionRanges, graphIntervalMs: 50 }, delivery);
    }

    setSamplingPlan(plan, delivery = this._delivery) {
        this._delivery = delivery;
        this._plan = plan || null;
        const frequencyHz =
            plan?.graphIntervalMs > 0 ? 1000 / Number(plan.graphIntervalMs) : this.options.frequencyHz || 30;
        const compiled = compileXrDapPlan({
            graphItems: plan?.graphItems || [],
            sidebarItems: plan?.sidebarItems || [],
            ramSectionRanges: plan?.ramSectionRanges || [],
            frequencyHz,
            memoryAp: this.memoryAp,
            unlimited: plan?.unlimited === true,
            unlimitedPeriodUs: this.unlimitedPeriodUs
        });
        this._compiled = compiled.supported ? compiled : null;
        if (!this.stopped && this._handle && this.samplingEnabled) {
            void this._reconfigureSampling();
        }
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
        const periodMs = compiled ? compiled.periodUs / 1000 : this.options.intervalMs || 100;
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
            xrdapRingBytes: this._ringBytes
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
                if (info.version !== 2 || (info.features & CAP_SAMPLE) === 0) {
                    throw Object.assign(new Error("Probe does not support XRDAP v2 hardware sampling"), {
                        code: "XRDAP_UNSUPPORTED_FIRMWARE"
                    });
                }
                this._maxReadItems = Math.min(info.maxItems || MAX_XRDAP_ITEMS, MAX_XRDAP_ITEMS);
                this._ringBytes = info.ringBytes;
                await this._checkTargetIdentity(handle);
                this._writeSupported =
                    (info.features & CAP_WRITE) !== 0 && typeof this.native.writeStatic === "function";
                if (this.samplingEnabled && this._compiled) {
                    await this._startProbeSamplingLocked();
                }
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
    }

    async _reconfigureSampling() {
        return this._enqueue(async () => {
            if (!this._handle || this.stopped || this.connectionFailed) return;
            if (
                this.samplingEnabled &&
                this._subscription?.plan === this._compiled &&
                this._subscription?.delivery === this._delivery
            )
                return;
            this._cancelPollTimer();
            if (this._subscription) {
                await this._stopAndDrainLocked();
            }
            if (this.recoveringReads) this._readRecovery = { ...this._readRecovery, state: "cancelled" };
            if (this.samplingEnabled && this._compiled && !this.stopped) {
                await this._startProbeSamplingLocked();
            }
        }).catch((error) => this._handleSessionFailure(error));
    }

    _subStartFallbackClock(error) {
        if (error?.code !== "XRDAP_STATUS") return 0;
        if (error.command !== SUB_START_COMMAND || error.status !== STATUS_NO_TARGET) return 0;
        return this.clockHz > FALLBACK_CLOCK_HZ ? FALLBACK_CLOCK_HZ : 0;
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
            const fromKhz = Math.round(this.clockHz / 1000);
            this.invalidateTarget();
            this._reconnecting = true;
            try {
                await this.native.connectSwd(this._handle, fallbackClockHz);
                this.clockHz = fallbackClockHz;
                await this._checkTargetIdentity(this._handle);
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
            graphNames: new Set(compiled.graphNames),
            sidebarNames: new Set(compiled.sidebarNames),
            sidebarOnlyNames: compiled.sidebarNames.filter((name) => !compiled.graphNames.includes(name))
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
        const { plan, graphNames, sidebarNames, sidebarOnlyNames, delivery } = subscription;
        this._ringBytes = meta.ringBytes;
        this._backlogBytes = meta.remainingBytes;
        if (meta.skipped > this._lastSkipped) {
            this._missedDeadlines += meta.skipped - this._lastSkipped;
        }
        this._lastSkipped = meta.skipped;

        const frames = decodePackedFrames(this._pollBuffer, meta.writtenFrames, plan.items);
        const dropDelta = meta.dropped > this._lastDropped ? meta.dropped - this._lastDropped : 0;
        this._lastDropped = meta.dropped;
        this._lastFailedValues = Number(meta.failedValues) || 0;

        const outFrames = new Array(frames.length);
        let graphFrames = 0;
        let sidebarFrames = 0;
        let hasSidebarOnly = false;
        let frameBytes = 10 * frames.length;
        let persistentFailure = false;
        for (let i = 0; i < frames.length; i++) {
            const frame = frames[i];
            const frameSamples = reassembleFrameSamples(frame.values, plan.compositeSpans);
            const samples = [];
            let reads = 0;
            let failed = 0;
            let graphValid = false;
            let sidebarValid = false;
            for (const [index, read] of frame.values.entries()) {
                if (read) {
                    reads++;
                    frameBytes += plan.items[index].size;
                    if (read.failed) failed++;
                }
                const sample = frameSamples[index];
                if (!sample) continue;
                samples.push(sample);
                hasSidebarOnly ||= sidebarNames.has(sample.name) && !graphNames.has(sample.name);
                if (!sample.failed) {
                    graphValid ||= graphNames.has(sample.name);
                    sidebarValid ||= sidebarNames.has(sample.name);
                }
            }
            graphFrames += Number(graphValid);
            sidebarFrames += Number(sidebarValid);
            this._failedReads += failed;
            persistentFailure = this._trackReadFailures(Number(frame.probeUs) / 1000, failed > 0 && failed === reads);

            const rawUs = frame.hostUnixUs;
            const deliveredUs = this._lastDeliveredUs;
            const micros = deliveredUs === null || rawUs > deliveredUs ? rawUs : deliveredUs + 1n;
            this._lastDeliveredUs = micros;
            const t = Number(micros) / 1000;
            outFrames[i] = { t, samples };
        }
        this._updateThroughput(frameBytes, outFrames.length, graphFrames, sidebarFrames);

        if (dropDelta > 0) {
            const gapT = outFrames.length
                ? outFrames[0].t
                : this._lastDeliveredUs !== null
                  ? Number(this._lastDeliveredUs) / 1000
                  : this.clock.now();
            this.handlers.onSampleGap?.(
                { startT: gapT, endT: gapT, reason: "probe_ring_overflow", droppedFrames: dropDelta },
                delivery
            );
        }

        if (outFrames.length) {
            const lastT = outFrames[outFrames.length - 1].t;
            const includeSidebar = plan.sidebarNames.length > 0 && lastT - this._lastSidebarT >= SIDEBAR_INTERVAL_MS;
            if (includeSidebar) this._lastSidebarT = lastT;
            const consumers = {
                graphNames: plan.graphNames,
                sidebarNames: includeSidebar ? plan.sidebarNames : hasSidebarOnly ? sidebarOnlyNames : []
            };
            if (typeof this.handlers.onSampleFrames === "function") {
                this.handlers.onSampleFrames(outFrames, consumers, delivery);
            } else {
                for (const frame of outFrames) {
                    this.handlers.onSample?.(frame.samples, frame.t, consumers, delivery);
                }
            }
        }
        return { hasData: graphFrames > 0 || sidebarFrames > 0, persistentFailure };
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

    _updateThroughput(frameBytes, frames, graphFrames, sidebarFrames) {
        const now = this._nowMs();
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

    async _stopAndDrainLocked(discardPending = false) {
        const subscription = this._subscription;
        if (!this._handle || !subscription) return;
        await this.native.subStop(this._handle);
        for (let i = 0; !discardPending && i < MAX_DRAIN_ITERATIONS; i++) {
            const meta = await this.native.subPoll(this._handle, this._pollBuffer);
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
            for (const chunk of alignedReadChunks(address, size, this.memoryAp)) {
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
        const guard = () => {
            if (!this._handle || this.stopped || this.connectionFailed || this.targetEpoch !== epoch)
                throw Object.assign(new Error("XR-DAP target changed during the read"), {
                    code: "DEBUG_STATE_CHANGED"
                });
            if (this._nowMs() > deadline)
                throw Object.assign(new Error("XR-DAP read exceeded its time budget"), {
                    code: "LIVE_READ_BUDGET_EXCEEDED"
                });
        };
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
            const read = async (address, size) => (await this._readStaticRanges([{ address, size }], guard))[0].bytes;
            const budget = { bytes: 0, commands: 0, deadline: t + Math.min(MAX_DEBUG_CYCLE_MS, timeoutMs) };
            let fixedIndex = 0;
            const samples = [];
            for (const item of items) {
                if (!item.runtimeLayout) {
                    samples.push({ ...fixed[fixedIndex++], t });
                    continue;
                }
                try {
                    const reader = new RuntimeObjectReader(item, read, guard, budget, { clock: this.clock });
                    samples.push({ name: item.name, t, runtimeTree: await reader.sample() });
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

    async writeAndVerify(items = [], timeoutMs = 5000, preconditions = [], expectedTargetEpoch, sidebarGuard) {
        if (!Array.isArray(items) || !items.length) return { before: [], after: [], halted: false };
        const plan = validateXrDapWriteItems(items, this.memoryAp);
        validateWritePreconditions(preconditions, items);
        const requestEpoch = expectedTargetEpoch ?? this.targetEpoch;
        const deadline = this._nowMs() + timeoutMs;
        return this._enqueue(async () => {
            const handle = this._handle;
            let writtenItems = 0;
            let resultUnknown = false;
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
                    async (address, size) => {
                        const chunks = [...alignedReadChunks(address, size, this.memoryAp)];
                        if (chunks.length > this._maxReadItems)
                            throw Object.assign(new Error("XR-DAP descriptor exceeds the probe read limit"), {
                                code: "LIVE_WRITE_BUDGET_EXCEEDED"
                            });
                        const result = await this.native.readStatic(handle, chunks);
                        assertCurrent();
                        const parts = chunks.map(({ size }, index) => staticReadBytes(result[index], size));
                        return parts.every(Boolean) ? Buffer.concat(parts) : null;
                    },
                    writtenItems
                );
                assertCurrent();
            };
            const readSamples = async () => {
                const t = this.clock.now();
                const result = await this.native.readStatic(handle, plan);
                assertCurrent();
                return plan.map(({ name, size }, index) => ({ name, t, bytes: staticReadBytes(result[index], size) }));
            };
            try {
                assertCurrent();
                if (plan.length > this._maxReadItems)
                    throw Object.assign(new Error(`XR-DAP supports at most ${this._maxReadItems} items per write`), {
                        code: "XRDAP_UNSUPPORTED_WRITE_ITEM"
                    });
                if (preconditions.length) await verify();
                const before = await readSamples();
                if (before.some(({ bytes }) => !bytes))
                    throw Object.assign(new Error("Could not read all XR-DAP variables before writing"), {
                        code: "XRDAP_WRITE_FAILED"
                    });
                const batchSize = preconditions.length ? 1 : plan.length;
                for (let offset = 0; offset < plan.length; offset += batchSize) {
                    const batch = plan.slice(offset, offset + batchSize);
                    if (preconditions.length) await verify();
                    assertCurrent();
                    resultUnknown = true;
                    const result = await this.native.writeStatic(handle, batch);
                    // The firmware continues after an item fails. Count every acknowledgement,
                    // and leave failed items unconfirmed because a multiword write may be partial.
                    writtenItems += batch.filter((_, index) => result[index]?.status === 0).length;
                    const failed = batch.findIndex((_, index) => result[index]?.status !== 0);
                    if (failed !== -1)
                        throw Object.assign(new Error(`XR-DAP write did not confirm ${batch[failed].name}`), {
                            code: "XRDAP_WRITE_FAILED",
                            details: { status: result[failed]?.status }
                        });
                    resultUnknown = false;
                }
                assertCurrent();
                const after = await readSamples();
                if (preconditions.length) await verify();
                assertCurrent();
                return { before, after, halted: false };
            } catch (error) {
                error.retryable = false;
                error.details = {
                    ...error.details,
                    written: writtenItems > 0 ? true : resultUnknown ? null : false,
                    writtenItems,
                    totalItems: plan.length,
                    resultUnknown,
                    verified: false
                };
                throw error;
            }
        });
    }

    async peripheralTransaction(request) {
        const { reads, writes, endian } = normalizePeripheralTransaction(request);
        if (writes.length)
            throw Object.assign(new Error("XR-DAP peripheral access is read-only"), {
                code: "PERIPHERAL_ACCESS_UNSUPPORTED"
            });
        if (endian !== "little")
            throw Object.assign(new Error("XR-DAP peripheral reads require a little-endian target"), {
                code: "PERIPHERAL_ACCESS_UNSUPPORTED"
            });
        const epoch = this.targetEpoch;
        return this._enqueue(async () => {
            const assertCurrent = () => {
                if (!this._handle || this.stopped || this.connectionFailed || this.targetEpoch !== epoch)
                    throw Object.assign(new Error("XR-DAP target changed during peripheral access"), {
                        code: "DEBUG_STATE_CHANGED"
                    });
            };
            const output = { reads: [], writes: [] };
            assertCurrent();
            for (let offset = 0; offset < reads.length; offset += this._maxReadItems) {
                const items = reads.slice(offset, offset + this._maxReadItems);
                const result = await this.native.readStatic(
                    this._handle,
                    items.map(({ size, address }, id) => ({ ap: this.memoryAp, size, addr: address, id }))
                );
                assertCurrent();
                for (const [index, { size, address }] of items.entries()) {
                    const value = result[index];
                    if (value?.status !== 0)
                        throw Object.assign(new Error(`XR-DAP peripheral read failed at 0x${address.toString(16)}`), {
                            code: "XRDAP_ITEM",
                            details: { address, status: value?.status }
                        });
                    const bytes = Buffer.alloc(4);
                    bytes.writeUInt32LE(value.value >>> 0);
                    output.reads.push(Array.from(bytes.subarray(0, size)));
                }
            }
            return output;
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
        this.samplingEnabled = false;
        if (this.recoveringReads) this._readRecovery = { ...this._readRecovery, state: "cancelled" };
        this._cancelPollTimer();
        return this._enqueue(async () => {
            try {
                if (this._subscription) {
                    await this._stopAndDrainLocked(discardPending);
                }
            } finally {
                await this._closeHandle();
            }
            return !this._closeFailed;
        });
    }
}

module.exports = { XrDapSamplingSession };
