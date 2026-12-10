"use strict";
const { SYSTEM_CLOCK } = require("./samplingClock");
const { ProbeRsProcess } = require("./probeRsProcess");
const { nativeRecipe, nativePlan, unpackRecipe } = require("./probeRsReadPlan");
const { readRuntimeObjects } = require("./probeRsRuntimeRead");
const { peripheralTransaction } = require("./probeRsPeripheral");
const { rttControl } = require("./probeRsRtt");
const { validateManagedWritePlan, variableWriteTransaction } = require("./memoryWrite");
const { validateWritePreconditions } = require("./writePreconditions");
const CAPABILITIES = Object.freeze({
    read: true,
    runtimeRead: false,
    write: false,
    guardedWrite: false,
    peripherals: false,
    clearBacklogOnDegraded: true,
    rttBatch: false,
    rtt: false
});
const unsupported = () =>
    Object.assign(new Error("This operation requires the OpenOCD sampling backend"), {
        code: "BACKEND_UNSUPPORTED",
        retryable: false
    });
const cancelledRead = () =>
    Object.assign(new Error("Native read belongs to an old target generation"), {
        code: "LIVE_READ_CANCELLED"
    });

class ProbeRsSamplingSession {
    constructor(options, handlers = {}, dependencies = {}) {
        this.options = options;
        this.handlers = handlers;
        this.clock = { ...SYSTEM_CLOCK, ...options.clock };
        /** @type {{read: boolean, runtimeRead: boolean, write: boolean, guardedWrite: boolean, peripherals: boolean, rttBatch: boolean, rtt: boolean}} */
        this.capabilities = CAPABILITIES;
        this.mode = options.mode === "debug" ? "debug" : "standalone";
        this.stopped = false;
        this._pollFailureLocked = false;
        this.samplingEnabled = this.mode !== "debug";
        this.targetEpoch = 0;
        this.rttTargetEpoch = 0;
        this.generation = 0;
        this.holdGeneration = 0;
        this.points = [];
        this.hostHoldMs = 0;
        this.planInput = {
            graphItems: [],
            sidebarItems: [],
            ramSectionRanges: [],
            graphIntervalMs: options.intervalMs || 33
        };
        this.plan = nativePlan(this.planInput);
        this.client = new ProbeRsProcess(
            options,
            {
                onSamples: (message) => this.onSamples(message),
                onStats: (generation, missed) => {
                    if (
                        generation === this.generation &&
                        Number.isSafeInteger(missed) &&
                        missed >= this.missedDeadlines
                    )
                        this.missedDeadlines = missed;
                },
                onSamplingError: (error, generation) => this.samplingFailed(error, generation),
                onFailure: (error) => this.fail(error)
            },
            dependencies
        );
        this.server = { child: null };
    }
    get unlimitedActive() {
        return this.plan.rate.unlimitedActive;
    }
    async start() {
        if (this.stopped) throw new Error("Native session already stopped");
        const debug = this.mode === "debug";
        const programming = debug && this.options.native.debug?.images?.length > 0;
        const method = programming ? "debug.launch" : debug ? "debug.start" : "sampling.start";
        const pending = this.client.start(this.options.native, method, programming ? 120000 : 30000);
        this.server.child = this.client.child;
        try {
            const ready = await pending;
            if (ready?.protocol !== 1 || ready.elfSha256 !== this.options.native.elfSha256)
                throw Object.assign(new Error("Native sampler identity or protocol mismatch"), {
                    code: "PROBE_RS_PROTOCOL_ERROR"
                });
            if (debug && !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(ready.gdbTarget || "")) {
                if (programming)
                    throw Object.assign(new Error("Native debug returned an invalid GDB address"), {
                        code: "PROBE_RS_PROTOCOL_ERROR"
                    });
                throw Object.assign(new Error("Update the probe-rs helper to enable managed debugging"), {
                    code: "PROBE_RS_DEBUG_HELPER_OLD",
                    i18nKey: "backend.debugHelperOld"
                });
            }
            if (this.stopped) throw new Error("Native startup cancelled");
            this.ramRanges = ready.ramRanges;
            this.readRanges = Array.isArray(ready.readRanges) ? ready.readRanges : ready.ramRanges;
            this.runtimeRanges = ready.runtimeRanges;
            this.runtimeWriteRanges = Array.isArray(ready.runtimeWriteRanges)
                ? ready.runtimeWriteRanges
                : this.ramRanges;
            this.capabilities = {
                ...CAPABILITIES,
                runtimeRead: ready.capabilities?.runtimeRead === true && Array.isArray(this.runtimeRanges),
                write: ready.capabilities?.write === true,
                guardedWrite: ready.capabilities?.guardedWrite === true,
                peripherals: ready.capabilities?.peripherals === true,
                rttBatch: ready.capabilities?.rttBatch === true,
                rtt: ready.capabilities?.rtt === true
            };
            this.linkSpeedKhz = ready.speedKhz;
            this.adaptiveSpeed =
                ready.adaptiveSpeed && typeof ready.adaptiveSpeed === "object" ? ready.adaptiveSpeed : null;
            const now = this.clock.now?.();
            const mono = this.clock.monotonicMs?.();
            this._wallMonoBaseline = Number.isFinite(now) && Number.isFinite(mono) ? now - mono : undefined;
            this._wallTimeShift = 0;
            this.ready = true;
            await this.publishPlan();
            this.handlers.onConnectionConfirmed?.();
            return ready;
        } catch (error) {
            if (
                debug &&
                error?.code === "PROBE_RS_CONNECTION_FAILED" &&
                /First request must initialize/.test(error.message)
            ) {
                error.code = "PROBE_RS_DEBUG_HELPER_OLD";
                error.i18nKey = "backend.debugHelperOld";
            }
            this.fail(error);
            throw error;
        }
    }
    fail(error) {
        if (this.connectionFailed || this.stopped) return;
        this.connectionFailed = true;
        this.cancelRuntimeTimer();
        this._pollFailureLocked = true;
        this.connectionError = error;
        this.samplingEnabled = false;
        this.targetEpoch++;
        this.generation++;
        void this.client.stop().catch(() => {});
        this.handlers.onDisconnect?.(error);
    }
    samplingFailed(error, generation = this.generation) {
        if (this.stopped || this.connectionFailed || generation !== this.generation) return;
        if (this.mode !== "debug") return this.fail(error);
        this.samplingEnabled = false;
        this._pollFailureLocked = true;
        this.points = [];
        this.cancelRuntimeTimer();
        this.handlers.onDegraded?.(error);
    }
    setWatch(items, ramSectionRanges = []) {
        return this.setSamplingPlan({
            graphItems: items,
            sidebarItems: [],
            ramSectionRanges,
            graphIntervalMs: this.planInput.graphIntervalMs,
            unlimited: this.planInput.unlimited
        });
    }
    setSamplingPlan(plan) {
        this.generation++;
        try {
            const next = nativePlan(this.mode === "debug" ? { ...plan, unlimited: false } : plan);
            this.planInput = plan;
            this.plan = next;
            this.points = [];
            if (this.mode === "debug") this._pollFailureLocked = false;
            return this.publishPlan(false);
        } catch (error) {
            this.samplingFailed(error);
            if (this.mode === "debug") return this.publishPlan(false);
            throw error;
        }
    }
    publishPlan(invalidate = true) {
        if (invalidate) this.generation++;
        this.missedDeadlines = 0;
        this.cancelRuntimeTimer();
        if (!this.ready || this.stopped || this.connectionFailed) return Promise.resolve();
        const { rate, recipes } = this.plan;
        const generation = this.generation;
        const pending = this.client.request("plan", {
            generation: this.generation,
            recipes: recipes.map((recipe) => recipe.groups.map(({ address, count }) => ({ address, count }))),
            graph: rate.graphItems.length > 0,
            sidebar: rate.sidebarItems.length > 0,
            graphIntervalMs: rate.graphIntervalMs,
            unlimited: rate.unlimitedActive,
            enabled: this.samplingEnabled
        });
        this.scheduleRuntime();
        return pending.catch((error) => {
            if (this.mode !== "debug") throw error;
            this.samplingFailed(error, generation);
        });
    }
    setIntervalMs(intervalMs) {
        const interval = Math.max(5, Math.min(10000, Number(intervalMs) || 33));
        this.options.intervalMs = interval;
        return this.setSamplingPlan({ ...this.planInput, graphIntervalMs: interval });
    }
    setSamplingEnabled(enabled) {
        this.samplingEnabled = !!enabled && !this.stopped && !this.connectionFailed && !this._pollFailureLocked;
        this.publishPlan().catch((error) => this.fail(error));
        return this.samplingEnabled;
    }
    setHostHold(held) {
        if (!!held === !!this.held) return;
        const now = this.clock.monotonicMs();
        if (this.heldSince !== undefined) this.hostHoldMs += now - this.heldSince;
        this.held = !!held;
        this.holdGeneration++;
        this.heldSince = held ? now : undefined;
        if (held) this.cancelRuntimeTimer();
        else this.scheduleRuntime();
        if (this.ready && !this.stopped) this.client.request("hold", this.held).catch((error) => this.fail(error));
    }
    setPauseReason(reason) {
        this.pauseReason = reason || null;
    }
    invalidateTarget(preserveRtt = false) {
        this.targetEpoch++;
        if (!preserveRtt) this.rttTargetEpoch++;
        return this.publishPlan();
    }
    cancelRuntimeTimer() {
        if (this.runtimeTimer === undefined) return;
        this.clock.cancel(this.runtimeTimer);
        this.runtimeTimer = undefined;
    }
    scheduleRuntime() {
        const rate = this.plan.runtimeRate;
        if (
            !this.ready ||
            !this.samplingEnabled ||
            this.held ||
            this.stopped ||
            this.connectionFailed ||
            this.runtimeBusy ||
            this.runtimeTimer !== undefined ||
            !rate.items.length
        )
            return;
        this.runtimeTimer = this.clock.schedule(() => {
            this.runtimeTimer = undefined;
            const generation = this.generation;
            void this.sampleRuntime().catch((error) => {
                this.samplingFailed(error, generation);
                if (this.mode === "debug" && this._pollFailureLocked) void this.publishPlan();
            });
        }, rate.delay(this.clock.monotonicMs()));
    }
    async sampleRuntime() {
        const generation = this.generation;
        const holdGeneration = this.holdGeneration;
        const epoch = this.targetEpoch;
        const rate = this.plan.runtimeRate;
        const due = rate.due(this.clock.monotonicMs(), 0);
        const guard = () => {
            this.assertReadCurrent(epoch);
            if (
                generation !== this.generation ||
                holdGeneration !== this.holdGeneration ||
                this.held ||
                !this.samplingEnabled
            )
                throw cancelledRead();
        };
        this.runtimeBusy = true;
        try {
            const t = this.clock.sampleNow();
            const samples = await readRuntimeObjects(
                due.items,
                t,
                guard,
                {
                    bytes: 0,
                    commands: 0,
                    deadline: this.clock.now() + 1000
                },
                this
            );
            guard();
            const delivered = rate.deliver(samples, t, due);
            if (delivered.length) this.handlers.onSample?.(delivered, t, due);
        } catch (error) {
            if (error.code !== "LIVE_READ_CANCELLED") throw error;
        } finally {
            this.runtimeBusy = false;
            this.scheduleRuntime();
        }
    }
    onSamples(message) {
        if (this.stopped || this.connectionFailed || !this.samplingEnabled || message.generation !== this.generation)
            return;
        const recipe = this.plan.recipes[message.recipe];
        const graphNames = message.recipe & 1 ? this.plan.rate.graphItems.map((item) => item.name) : [];
        const sidebarNames = message.recipe & 2 ? this.plan.rate.sidebarItems.map((item) => item.name) : [];
        try {
            if (this._wallMonoBaseline !== undefined) {
                const now = this.clock.now?.();
                const mono = this.clock.monotonicMs?.();
                if (Number.isFinite(now) && Number.isFinite(mono)) {
                    const drift = now - mono - this._wallMonoBaseline;
                    if (drift - (this._wallTimeShift || 0) > 250) this._wallTimeShift = drift;
                }
            }
            const shift = this._wallTimeShift || 0;
            for (const entry of message.samples) {
                if (this.lastRawTimestamp !== undefined && entry.t < this.lastRawTimestamp)
                    throw new Error("Native time moved backwards");
                this.lastRawTimestamp = entry.t;
                const t = entry.t + shift;
                this.lastTimestamp = t;
                const samples = unpackRecipe(recipe, entry.bytes, t);
                const due = { clock: t, graphNames, sidebarNames };
                const delivered = this.plan.rate.deliver(samples, t, due);
                this.totalBytes = (this.totalBytes || 0) + message.byteCount;
                this.points.push({ t, duration: entry.durationMs, totalBytes: this.totalBytes });
                this.handlers.onSample?.(delivered, t, due);
            }
            const minimum = this.points.at(-1).t - 3000;
            const first = this.points.findIndex((point) => point.t >= minimum);
            if (first > 0) this.points.splice(0, first);
            if (this.points.length > 16384) this.points.splice(0, this.points.length - 16384);
        } catch (error) {
            this.fail(error);
        }
    }
    stats() {
        const points = this.points;
        const span = points.length > 1 ? points.at(-1).t - points[0].t : 0;
        const durations = points
            .slice(-128)
            .map((point) => point.duration)
            .sort((a, b) => a - b);
        const holding = this.heldSince === undefined ? 0 : this.clock.monotonicMs() - this.heldSince;
        const runtime = this.plan.runtimeRate.stats(this.clock.monotonicMs());
        const fixed = this.plan.rate.stats(this.lastTimestamp);
        const targetInterval = Math.min(this.plan.rate.requestedIntervalMs, this.plan.runtimeRate.requestedIntervalMs);
        const interval = Number.isFinite(targetInterval) ? targetInterval : this.planInput.graphIntervalMs;
        return {
            backend: "probe-rs",
            linkSpeedKhz: this.linkSpeedKhz,
            adapterSpeedKhz: this.linkSpeedKhz,
            adaptiveSpeed: this.adaptiveSpeed || null,
            unlimited: this.planInput.unlimited === true,
            unlimitedActive: this.unlimitedActive,
            unlimitedSuppressedReason:
                this.planInput.unlimited && this.mode === "debug"
                    ? "debug"
                    : this.planInput.unlimited && !this.unlimitedActive && this.plan.runtimeRate.graphItems.length
                      ? "runtime"
                      : null,
            limitedBy: this.held ? "host" : "probe",
            hostHoldMs: this.hostHoldMs + holding,
            targetIntervalMs: interval,
            effectiveIntervalMs: this.unlimitedActive ? 0 : interval,
            actualHz: span > 0 ? ((points.length - 1) * 1000) / span : Math.max(runtime.graphHz, runtime.sidebarHz),
            bytesPerSecond: span > 0 ? ((points.at(-1).totalBytes - points[0].totalBytes) * 1000) / span : 0,
            p95DurationMs: durations.length ? durations[Math.ceil(durations.length * 0.95) - 1] : 0,
            missedDeadlines: this.missedDeadlines ?? 0,
            pauseReason: this.pauseReason || (this.stopped ? "stopped" : null),
            consumers: {
                ...fixed,
                graphHz: this.plan.rate.graphItems.length ? fixed.graphHz : runtime.graphHz,
                graphTargetHz: this.plan.rate.graphItems.length ? fixed.graphTargetHz : runtime.graphTargetHz,
                sidebarHz: this.plan.rate.sidebarItems.length ? fixed.sidebarHz : runtime.sidebarHz
            }
        };
    }
    assertReadCurrent(epoch) {
        if (epoch !== this.targetEpoch || this.stopped || this.connectionFailed) throw cancelledRead();
    }
    assertRttCurrent(epoch) {
        if (epoch !== this.rttTargetEpoch || this.stopped || this.connectionFailed) throw cancelledRead();
    }
    async transferRead(method, ranges, deadline) {
        const remaining = deadline - this.clock.now();
        if (remaining <= 0)
            throw Object.assign(new Error("Runtime object time budget exceeded"), {
                code: "LIVE_READ_BUDGET_EXCEEDED",
                details: { reason: "deadline" }
            });
        const result = await this.client.request(method, ranges, remaining);
        if (
            !Number.isFinite(result.t) ||
            !Array.isArray(result.bytes) ||
            result.bytes.length !== ranges.reduce((sum, range) => sum + range.count, 0) ||
            result.bytes.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
        )
            throw new Error("Native read returned invalid bytes");
        return { t: result.t, bytes: Buffer.from(result.bytes) };
    }
    async readRuntimeRanges(ranges, deadline) {
        const schema = ranges.map(({ address, size }) => ({ address, count: size }));
        if (
            schema.some(
                ({ address, count }) =>
                    !this.runtimeRanges.some(({ start, end }) => address >= start && address + count <= end)
            )
        )
            throw Object.assign(new Error("Runtime object is outside verified ELF memory"), {
                code: "LIVE_ADDRESS_NOT_RAM"
            });
        let result;
        try {
            result = await this.transferRead("readRuntime", schema, deadline);
        } catch (error) {
            if (error.code === "PROBE_RS_REQUEST_FAILED") error.code = "LIVE_MEMORY_UNAVAILABLE";
            throw error;
        }
        let offset = 0;
        return schema.map(({ count }) => {
            const block = result.bytes.subarray(offset, offset + count);
            offset += count;
            return block;
        });
    }
    async readOnce(items, timeoutMs = 2500) {
        if (!this.ready) throw new Error("Native sampling session is not ready");
        const epoch = this.targetEpoch;
        const guard = () => this.assertReadCurrent(epoch);
        guard();
        const deadline = this.clock.now() + timeoutMs;
        const fixed = items.filter((item) => !item.runtimeLayout);
        const runtime = items.filter((item) => item.runtimeLayout);
        const recipe = nativeRecipe(fixed, this.readRanges || this.ramRanges || this.plan.ranges);
        const ranges = recipe.groups.map(({ address, count }) => ({ address, count }));
        const data = fixed.length ? await this.transferRead("read", ranges, deadline) : null;
        guard();
        const samples = data ? unpackRecipe(recipe, data.bytes, data.t) : [];
        const trees = await readRuntimeObjects(
            runtime,
            this.clock.sampleNow(),
            guard,
            {
                bytes: recipe.byteCount,
                commands: ranges.length,
                deadline: Math.min(deadline, this.clock.now() + 1000)
            },
            this
        );
        guard();
        return samples.concat(trees);
    }
    async readDescriptor(address, size) {
        return (await this.readRuntimeRanges([{ address, size }], this.clock.now() + 1000))[0];
    }
    async writeAndVerify(items, timeoutMs = 5000, preconditions = [], requestEpoch = this.targetEpoch, sidebarGuard) {
        if (
            !this.capabilities.write ||
            (!this.capabilities.guardedWrite && (preconditions.length || items.some((item) => item.runtimeWrite)))
        )
            throw unsupported();
        if (this.writing)
            throw Object.assign(new Error("A native variable write is in progress"), { code: "PROBE_BUSY" });
        if (!this.capabilities.guardedWrite) validateManagedWritePlan(items);
        if (
            !Array.isArray(items) ||
            items.length > 64 ||
            items.some(
                ({ address, bytes }) =>
                    !Number.isSafeInteger(address) || ![1, 2, 4].includes(bytes?.length) || address % bytes.length
            )
        )
            throw Object.assign(new Error("Invalid native variable write width"), { code: "INVALID_WRITE_PLAN" });
        validateWritePreconditions(preconditions, items);
        const contains = (ranges, item) =>
            ranges?.some(({ start, end }) => item.address >= start && item.address + item.bytes.length <= end);
        for (const item of items) {
            const writable = item.runtimeWrite ? this.runtimeWriteRanges : this.ramRanges;
            if (!contains(writable, item))
                throw Object.assign(new Error("Native writes require verified ELF RAM"), {
                    code: "LIVE_ADDRESS_NOT_RAM"
                });
        }
        const needsRuntimeRead = items.some((item) => !contains(this.ramRanges, item));
        const deadline = this.clock.now() + Math.min(5000, Math.max(1, Number(timeoutMs) || 5000));
        const assertCurrent = () => {
            if (requestEpoch !== this.targetEpoch || !this.ready || this.stopped || this.connectionFailed)
                throw Object.assign(new Error("Native write belongs to an old target generation"), {
                    code: "WRITE_TARGET_CHANGED"
                });
        };
        let nativeEpoch;
        const transaction = {
            clock: this.clock,
            get targetEpoch() {
                return requestEpoch;
            },
            _assertReadGuard: assertCurrent,
            _readMemoryBytes: (address, size) => this.readDescriptor(address, size),
            _readItems: async (readItems) => {
                if (!needsRuntimeRead) return { samples: await this.readOnce(readItems) };
                assertCurrent();
                const blocks = await this.readRuntimeRanges(readItems, deadline);
                assertCurrent();
                return { samples: readItems.map(({ name }, index) => ({ name, bytes: blocks[index] })) };
            },
            writer: {
                ...(this.capabilities.guardedWrite
                    ? {
                          writeItem: async (item, expected) => {
                              if (!expected || expected.length !== item.bytes.length)
                                  throw Object.assign(new Error("Cannot read the original variable value"), {
                                      code: "WRITE_TARGET_CHANGED",
                                      details: { resultUnknown: false }
                                  });
                              const result = await this.client.request(
                                  "writeGuarded",
                                  {
                                      address: item.address,
                                      bytes: Array.from(item.bytes),
                                      expected: Array.from(expected),
                                      checks: preconditions,
                                      epoch: nativeEpoch
                                  },
                                  Math.max(1, deadline - this.clock.now())
                              );
                              if (result?.written === false)
                                  throw Object.assign(
                                      new Error(
                                          "Variable state or access width changed. Resolve the variable again before writing."
                                      ),
                                      {
                                          code: result.unsupportedWidth
                                              ? "RUNTIME_WRITE_DISABLED"
                                              : "WRITE_TARGET_CHANGED",
                                          details: { resultUnknown: false }
                                      }
                                  );
                              if (result?.written !== true) throw new Error("Native write acknowledgment was invalid");
                              const bytes = result.readback;
                              return Array.isArray(bytes) &&
                                  bytes.length === item.bytes.length &&
                                  bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
                                  ? bytes
                                  : null;
                          }
                      }
                    : {}),
                writeBytes: async (address, bytes) => {
                    const accepted = await this.client.request(
                        "writeWord",
                        { address, bytes: Array.from(bytes) },
                        Math.max(1, deadline - this.clock.now())
                    );
                    if (accepted !== true) throw new Error("Native write acknowledgment was invalid");
                }
            }
        };
        this.writing = true;
        try {
            if (this.capabilities.guardedWrite) {
                nativeEpoch = await this.client.request("writeEpoch", null, Math.max(1, deadline - this.clock.now()));
                if (!Number.isSafeInteger(nativeEpoch)) throw new Error("Invalid native write generation");
            }
            return await variableWriteTransaction(transaction, items, {
                preconditions,
                requestEpoch,
                deadline,
                guard: null,
                nonHalting: true,
                sidebarGuard,
                trackOutcomes: true
            });
        } finally {
            this.writing = false;
        }
    }
    peripheralTransaction(request, timeoutMs = 5000) {
        return peripheralTransaction(this, request, timeoutMs);
    }
    async readChip() {
        const epoch = this.targetEpoch;
        this.assertReadCurrent(epoch);
        const info = await this.client.request("chip.read", null);
        this.assertReadCurrent(epoch);
        return { ...info, targetName: this.options.native.chip };
    }
    rttControl(request) {
        return this.capabilities.rtt ? rttControl(this, request) : Promise.reject(unsupported());
    }
    waitForIdle() {
        return this.ready ? this.client.request("read", []).then(() => true) : Promise.resolve(true);
    }
    waitForExit(timeoutMs) {
        return this.client.waitForExit(timeoutMs);
    }
    stop(timeoutMs) {
        this.cancelRuntimeTimer();
        this.stopped = true;
        this.samplingEnabled = false;
        this.targetEpoch++;
        this.generation++;
        return this.client.stop(timeoutMs);
    }
}
module.exports = { ProbeRsSamplingSession, CAPABILITIES };
