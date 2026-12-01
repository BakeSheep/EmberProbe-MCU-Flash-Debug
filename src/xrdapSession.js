"use strict";

const { SYSTEM_CLOCK } = require("./samplingClock");
const { getXrDapNative, decodePackedFrames } = require("./xrdapNative");
const { compileXrDapPlan } = require("./xrdapPlan");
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

const CAP_SAMPLE = 1 << 2;
const POLL_BUFFER_BYTES = 64 * 1024;
const SIDEBAR_THROTTLE_MS = 50;
const MAX_DRAIN_ITERATIONS = 128;
const ALLOWED_SCALAR_BYTES = new Set([1, 2, 4, 8]);

function staticReadBytes(res, size) {
    if (!res || res.status !== 0) return null;
    if (res.bytes) return Buffer.from(res.bytes.subarray ? res.bytes.subarray(0, size) : res.bytes);
    if (typeof res.value64 === "bigint") {
        const le = Buffer.alloc(8);
        le.writeBigUInt64LE(BigInt.asUintN(64, res.value64), 0);
        return le.subarray(0, size);
    }
    return Buffer.from(new Uint32Array([res.value >>> 0]).buffer, 0, Math.min(4, size));
}

function splitAlignedReadChunks(address, size) {
    const chunks = [];
    let offset = 0;
    while (offset < size) {
        const at = (address + offset) >>> 0;
        const rem = size - offset;
        const chunkSize = at % 4 === 0 && rem >= 4 ? 4 : at % 2 === 0 && rem >= 2 ? 2 : 1;
        chunks.push({ ap: 0, id: chunks.length, size: chunkSize, addr: at });
        offset += chunkSize;
    }
    return chunks;
}

function validateXrDapWriteItems(items) {
    return items.map((item, idx) => {
        const addr = Number(item?.address);
        const bytes = item?.bytes ? Buffer.from(item.bytes) : null;
        const size = bytes ? bytes.length : 0;
        const align = size === 8 ? 4 : size;
        if (
            !item?.name ||
            !Number.isInteger(addr) ||
            addr < 0 ||
            addr > 0xffffffff ||
            !ALLOWED_SCALAR_BYTES.has(size) ||
            addr % align !== 0
        ) {
            throw Object.assign(new Error(`Unsupported XRDAP write item: ${item?.name || idx}`), {
                code: "XRDAP_UNSUPPORTED_WRITE_ITEM"
            });
        }
        return { name: item.name, ap: 0, id: idx, size, addr: addr >>> 0, bytes };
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

        this._handle = null;
        this._queue = Promise.resolve();
        this._pollTimer = null;
        this._pollBuffer = Buffer.allocUnsafe(POLL_BUFFER_BYTES);
        this._plan = null;
        this._compiled = null;
        this._subRunning = false;
        this._lastDeliveredT = -Infinity;
        this._lastSidebarT = -Infinity;
        this._lastDropped = 0;
        this._lastSkipped = 0;
        this._lastFailedValues = 0;
        this._lastFrames = 0;
        this._lastWindowStartMs = this.clock.now();
        this._windowFrames = 0;
        this._actualHz = 0;
        this._bytesPerSecond = 0;
        this._missedDeadlines = 0;
        this._backlogBytes = 0;
        this._ringBytes = 0;
        this._samplingActive = false;

        this.samplingEnabled = false;
        this.stopped = false;
        this.connectionFailed = false;
        this.server = null;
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

    setWatch(items, ramSectionRanges = []) {
        this.setSamplingPlan({
            graphItems: [],
            sidebarItems: items || [],
            ramSectionRanges,
            graphIntervalMs: 50,
            unlimited: false
        });
    }

    setSamplingPlan(plan) {
        this._plan = plan || null;
        const frequencyHz =
            plan?.graphIntervalMs > 0 ? 1000 / Number(plan.graphIntervalMs) : this.options.frequencyHz || 30;
        const compiled = compileXrDapPlan({
            graphItems: plan?.graphItems || [],
            sidebarItems: plan?.sidebarItems || [],
            ramSectionRanges: plan?.ramSectionRanges || [],
            frequencyHz,
            unlimited: plan?.unlimited === true,
            unlimitedPeriodUs: this.unlimitedPeriodUs
        });
        this._compiled = compiled.supported ? compiled : null;
        if (!this.stopped && this._handle && this.samplingEnabled) {
            void this._reconfigureSampling();
        }
    }

    setIntervalMs(intervalMs) {
        if (!this._plan || !Number.isFinite(intervalMs) || intervalMs <= 0) return;
        this.setSamplingPlan({ ...this._plan, graphIntervalMs: intervalMs });
    }

    setSamplingEnabled(enabled) {
        const next = !!enabled && !this.stopped;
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
        const periodMs = this._compiled ? this._compiled.periodUs / 1000 : this.options.intervalMs || 100;
        return {
            backend: "xrdap",
            unlimited,
            unlimitedActive,
            unlimitedSuppressedReason: null,
            limitedBy: unlimitedActive ? (this._hostHold ? "host" : "probe") : null,
            hostHoldMs: 0,
            consumers: this._compiled
                ? {
                      graphHz: this._compiled.graphNames.length ? this._actualHz : 0,
                      sidebarHz: this._compiled.sidebarNames.length ? Math.min(20, this._actualHz) : 0,
                      graphTargetHz: unlimitedActive ? null : 1000 / (this._plan?.graphIntervalMs || 1000 / 30),
                      sidebarTargetHz: 20,
                      unlimited: unlimitedActive
                  }
                : undefined,
            targetIntervalMs: periodMs,
            effectiveIntervalMs: unlimitedActive ? 0 : periodMs,
            actualHz: this._actualHz,
            bytesPerSecond: this._bytesPerSecond,
            p95DurationMs: 0,
            missedDeadlines: this._missedDeadlines,
            pauseReason: this.stopped ? "stopped" : this._pauseReason,
            adapterSpeedKhz: Math.round(this.clockHz / 1000),
            baseAdapterSpeedKhz: Math.round(this.clockHz / 1000),
            adaptiveSpeed: null,
            xrdapDroppedFrames: this._lastDropped,
            xrdapSkippedTicks: this._lastSkipped,
            xrdapFailedValues: this._lastFailedValues,
            xrdapBacklogBytes: this._backlogBytes,
            xrdapRingBytes: this._ringBytes
        };
    }

    async start() {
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
                this._ringBytes = info.ringBytes;
                await this._checkTargetIdentity(handle);
                this.handlers.onConnectionConfirmed?.();
                if (this.samplingEnabled && this._compiled) {
                    await this._startProbeSamplingLocked();
                }
                return true;
            } catch (error) {
                this.connectionFailed = true;
                this._handle = null;
                await this.native.close(handle).catch(() => {});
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
                reqItems.push({ ap: 0, id: reqItems.length, size: 4, addr: (address + w * 4) >>> 0 });
            }
            fieldRanges.push({ field, start, words });
        }
        const results = await this.native.readStatic(handle, reqItems);
        const identity = { cpuid: "", idcode: "", uid: "" };
        for (const { field, start, words } of fieldRanges) {
            const slice = results.slice(start, start + words);
            if (slice.every((r) => r.status === 0)) {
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
            if (!this._handle || this.stopped) return;
            this._cancelPollTimer();
            if (this._subRunning) {
                await this._stopAndDrainLocked();
            }
            if (this.samplingEnabled && this._compiled && !this.stopped) {
                await this._startProbeSamplingLocked();
            }
        }).catch((error) => this._handleSessionFailure(error));
    }

    async _startProbeSamplingLocked() {
        if (!this._handle || !this._compiled || this.stopped) return;
        this._lastDropped = 0;
        this._lastSkipped = 0;
        this._lastFailedValues = 0;
        this._lastFrames = 0;
        this._windowFrames = 0;
        this._lastWindowStartMs = this.clock.now();
        await this.native.subStart(this._handle, this._compiled.periodUs, 0, this._compiled.items);
        this._subRunning = true;
        this._samplingActive = true;
        this._schedulePoll(Math.max(1, Math.min(10, Math.round(this._compiled.periodUs / 1000))));
    }

    _schedulePoll(delayMs) {
        this._cancelPollTimer();
        if (this.stopped || !this._subRunning || !this._handle) return;
        this._pollTimer = this.clock.schedule(() => {
            this._pollTimer = null;
            void this._enqueue(() => this._pollOnceLocked()).catch((error) => this._handleSessionFailure(error));
        }, delayMs);
    }

    async _pollOnceLocked() {
        if (this.stopped || !this._subRunning || !this._handle || !this._compiled) return;
        const meta = await this.native.subPoll(this._handle, this._pollBuffer);
        this._emitPollResult(meta);
        if (!meta.samplingOnProbe && meta.pendingFrames === 0 && meta.remainingBytes === 0) {
            this._subRunning = false;
            this._samplingActive = false;
            return;
        }
        const nextDelay = meta.pendingFrames > 0 || meta.remainingBytes > 0 ? 0 : Math.max(1, meta.suggestedWaitMs);
        this._schedulePoll(nextDelay);
    }

    _emitPollResult(meta) {
        this._ringBytes = meta.ringBytes;
        this._backlogBytes = meta.remainingBytes;
        this._samplingActive = meta.samplingOnProbe;
        if (meta.skipped > this._lastSkipped) {
            this._missedDeadlines += meta.skipped - this._lastSkipped;
        }
        this._lastSkipped = meta.skipped;

        const frames = decodePackedFrames(this._pollBuffer, meta.writtenFrames, this._compiled.items);
        const dropDelta = meta.dropped > this._lastDropped ? meta.dropped - this._lastDropped : 0;
        this._lastDropped = meta.dropped;
        this._lastFailedValues = Number(meta.failedValues) || 0;

        if (!frames.length && !dropDelta) return;

        const outFrames = new Array(frames.length);
        for (let i = 0; i < frames.length; i++) {
            const rawT = Number(frames[i].hostUnixUs) / 1000;
            const t = rawT > this._lastDeliveredT ? rawT : this._lastDeliveredT + 0.0001;
            this._lastDeliveredT = t;
            outFrames[i] = { t, samples: frames[i].values.filter(Boolean) };
        }

        if (dropDelta > 0) {
            const gapT = outFrames.length
                ? outFrames[0].t
                : this._lastDeliveredT > -Infinity
                  ? this._lastDeliveredT
                  : this.clock.now();
            this.handlers.onSampleGap?.({
                startT: gapT,
                endT: gapT,
                reason: "probe_ring_overflow",
                droppedFrames: dropDelta
            });
        }

        if (outFrames.length) {
            const lastT = outFrames[outFrames.length - 1].t;
            const includeSidebar =
                this._compiled.sidebarNames.length > 0 && lastT - this._lastSidebarT >= SIDEBAR_THROTTLE_MS;
            if (includeSidebar) this._lastSidebarT = lastT;
            const consumers = {
                graphNames: this._compiled.graphNames,
                sidebarNames: includeSidebar ? this._compiled.sidebarNames : []
            };
            this._updateThroughput(outFrames.length);
            if (typeof this.handlers.onSampleFrames === "function") {
                this.handlers.onSampleFrames(outFrames, consumers);
            } else {
                for (const frame of outFrames) {
                    this.handlers.onSample?.(frame.samples, frame.t, consumers);
                }
            }
        }
    }

    _updateThroughput(frameDelta) {
        const now = this.clock.now();
        this._windowFrames += frameDelta;
        this._lastFrames += frameDelta;
        const elapsedMs = now - this._lastWindowStartMs;
        if (elapsedMs >= 250) {
            this._actualHz = (this._windowFrames * 1000) / elapsedMs;
            const frameBytes = this._compiled ? 10 + this._compiled.items.reduce((s, i) => s + i.size, 0) : 0;
            this._bytesPerSecond = Math.round(this._actualHz * frameBytes);
            if (elapsedMs >= 1000) {
                this._windowFrames = 0;
                this._lastWindowStartMs = now;
            }
        }
    }

    async _stopAndDrainLocked() {
        if (!this._handle || !this._subRunning) return;
        await this.native.subStop(this._handle);
        for (let i = 0; i < MAX_DRAIN_ITERATIONS; i++) {
            const meta = await this.native.subPoll(this._handle, this._pollBuffer);
            this._emitPollResult(meta);
            if (meta.pendingFrames === 0 && meta.remainingBytes === 0 && !meta.samplingOnProbe) break;
        }
        this._subRunning = false;
        this._samplingActive = false;
    }

    _handleSessionFailure(error) {
        if (this.stopped) return;
        this.connectionFailed = true;
        this._pollFailureLocked = true;
        this.samplingEnabled = false;
        this._cancelPollTimer();
        this.handlers.onDisconnect?.(error);
    }

    async readOnce(items = []) {
        return this._enqueue(async () => {
            if (!this._handle || this.stopped) throw new Error("XRDAP session is not connected");
            const compiled = compileXrDapPlan({ sidebarItems: items });
            if (!compiled.supported) {
                throw Object.assign(new Error(`Unsupported XRDAP static read: ${compiled.reason}`), {
                    code: "XRDAP_UNSUPPORTED_ITEM"
                });
            }
            const results = await this.native.readStatic(this._handle, compiled.items);
            return results.map((res, i) => ({
                name: compiled.items[i].name,
                bytes: staticReadBytes(res, compiled.items[i].size)
            }));
        });
    }

    async writeAndVerify(items = [], _timeoutMs = 5000, preconditions = [], expectedTargetEpoch, sidebarGuard) {
        if (!Array.isArray(items) || !items.length) return { before: [], after: [], halted: false };
        validateWritePreconditions(preconditions, items);
        const requestEpoch = expectedTargetEpoch ?? this.targetEpoch;
        if (requestEpoch !== this.targetEpoch) {
            throw Object.assign(new Error("Dynamic write plan belongs to an old target generation"), {
                code: "WRITE_TARGET_CHANGED",
                retryable: false,
                details: { written: false, writtenItems: 0, resultUnknown: false }
            });
        }
        const plan = validateXrDapWriteItems(items);
        return this._enqueue(async () => {
            if (!this._handle || this.stopped) throw new Error("XRDAP session is not connected");
            assertSidebarWriteCurrent(sidebarGuard);
            if (requestEpoch !== this.targetEpoch) {
                throw Object.assign(new Error("Dynamic write plan belongs to an old target generation"), {
                    code: "WRITE_TARGET_CHANGED",
                    retryable: false,
                    details: { written: false, writtenItems: 0, resultUnknown: false }
                });
            }
            if (preconditions.length) {
                await verifyWritePreconditions(preconditions, async (address, size) => {
                    const chunks = splitAlignedReadChunks(address, size);
                    const res = await this.native.readStatic(this._handle, chunks);
                    if (res.some((r) => r.status !== 0)) return null;
                    return Buffer.concat(res.map((r, i) => staticReadBytes(r, chunks[i].size)));
                });
            }
            const tBefore = this.clock.now();
            const beforeRes = await this.native.readStatic(this._handle, plan);
            const before = beforeRes.map((res, i) => ({
                name: plan[i].name,
                bytes: staticReadBytes(res, plan[i].size),
                t: tBefore
            }));
            const writeRes = await this.native.writeStatic(this._handle, plan);
            const failedIdx = writeRes.findIndex((r) => r.status !== 0);
            if (failedIdx >= 0) {
                throw Object.assign(
                    new Error(
                        `XRDAP write failed for ${plan[failedIdx].name} (status 0x${writeRes[failedIdx].status
                            .toString(16)
                            .toUpperCase()})`
                    ),
                    {
                        code: "XRDAP_WRITE_FAILED",
                        retryable: false,
                        details: {
                            written: failedIdx > 0,
                            writtenItems: failedIdx,
                            totalItems: plan.length,
                            status: writeRes[failedIdx].status
                        }
                    }
                );
            }
            const tAfter = this.clock.now();
            const afterRes = await this.native.readStatic(this._handle, plan);
            const after = afterRes.map((res, i) => ({
                name: plan[i].name,
                bytes: staticReadBytes(res, plan[i].size),
                t: tAfter
            }));
            return { before, after, halted: false };
        });
    }

    async waitForIdle() {
        await this._queue;
        return true;
    }

    async waitForExit() {
        return true;
    }

    async stop() {
        this.stopped = true;
        this.samplingEnabled = false;
        this._cancelPollTimer();
        return this._enqueue(async () => {
            const handle = this._handle;
            if (!handle) return true;
            try {
                if (this._subRunning) {
                    await this._stopAndDrainLocked();
                }
            } finally {
                this._handle = null;
                await this.native.close(handle).catch(() => {});
            }
            return true;
        });
    }
}

module.exports = { XrDapSamplingSession };
