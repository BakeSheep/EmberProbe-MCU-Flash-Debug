"use strict";

const { SYSTEM_CLOCK } = require("./samplingClock");
const { NearDapTransport, nearDapError } = require("./nearDapTransport");
const { NearDapWifiTransport } = require("./nearDapWifiTransport");
const { NearDapSwd } = require("./nearDapSwd");
const {
    BIN_STREAM_DEFAULT_BATCH_BYTES,
    DEFAULT_WIFI_PORT,
    FW_FEAT_HIGH_RATE_STOP_SAFE,
    FW_FEAT_STREAM_MEM_OP,
    FW_FEAT_WIRED_SESSION_PAUSE,
    STREAM_FLAG_AUTO_ATTACH,
    STREAM_FLAG_DELTA_TS,
    STREAM_FLAG_KEEP_CONNECTED,
    STREAM_FLAG_SKIP_SWD_ERR,
    STREAM_MAX_VARS,
    STREAM_STATUS_PARAM_ERR,
    parseStreamBatch
} = require("./nearDapProtocol");
const {
    buildNearDapTelemetryMetrics,
    canUseInlineStreamWrite,
    createInlineStreamMemory,
    createSwdCoreMemory,
    executeWriteTransaction,
    hostPollPlanSignature,
    isInlineUnsupportedError,
    resolveStreamKeepaliveMs,
    resolveSwdFaultSlotOrder,
    sameHardwareStreamConfig,
    sampleNearDapRuntimeObject,
    validateWriteItems
} = require("./nearDapStreamOps");
const { DEFAULT_UNLIMITED_FREQUENCY_HZ, compileNearDapPlan, decodeStreamBatchToFrames } = require("./nearDapPlan");
const { MAX_COMPOSITE_BYTES } = require("./dwarf/layoutLimits");
const { MAX_DEBUG_CYCLE_MS } = require("./liveWatchReadPlan");
const { SIDEBAR_INTERVAL_MS } = require("./services/multiRatePlan");
const { validatePeripheralRequest } = require("./memoryWrite");
const { sameTarget, targetMismatchError } = require("./chip/targetIdentity");
const { CPUID_ADDR, idcodeBaseForTarget, uidBaseForTarget } = require("./chip/rules");
const { validateWritePreconditions } = require("./writePreconditions");
const { assertSidebarWriteCurrent } = require("./writeAccess");
const { controlCortexM, readChipInfoXrDap, readFaultInfoXrDap } = require("./xrdapCore");
const { normalizeSamplingLimits, normalizeSessionCapabilities } = require("./backends/contract");

const HOST_POLL_ITEMS = 8;
const HOST_POLL_BYTES = 16 * 1024;
const HOST_POLL_BUDGET_MS = 500;
const HOST_POLL_HYBRID_BUDGET_MS = 180;
const HOST_POLL_HYBRID_INTERVAL_MS = 500;
const HOST_POLL_INITIAL_HYBRID_DELAY_MS = 25;
const HOST_POLL_WRITE_YIELD_MS = 25;
const DRAIN_FINAL_TIMEOUT_MS = 120;
const WIRED_HYBRID_DRAIN_TIMEOUT_MS = 40;
const STOP_DELIVERY_CUTOFF_MS = 300;
const RATE_WINDOW_MS = 1000;
const RATE_WARMUP_MS = 100;
const SWD_ERR_RECOVERY_THRESHOLD = 5;
const MAX_SWD_RECOVERIES = 4;
const SWD_SAFE_STEPDOWN_HZ = 8000000;
const STREAM_VAR_FALLBACK_CAPS = Object.freeze([32, 16]);

const NEAR_DAP_SAMPLING_LIMITS = normalizeSamplingLimits({
    minFrequencyHz: 0.1,
    maxFrequencyHz: 100000,
    minIntervalMs: 0.01,
    maxIntervalMs: 10000,
    minClockKhz: 1000,
    maxClockKhz: 20000,
    clockStepKhz: 1000,
    supportsAdaptiveClock: false,
    supportsUnlimited: true
});

const NEAR_DAP_CAPABILITIES = normalizeSessionCapabilities({
    read: true,
    runtimeRead: true,
    write: true,
    guardedWrite: false,
    nonHaltingWordWrite: true,
    peripherals: true,
    rtt: false,
    rttTransport: "none",
    rttBatch: false,
    chipInfo: true,
    batchedFrames: true,
    drainOnStop: true,
    clearBacklogOnDegraded: false
});

function identityReads(target) {
    return [
        ["cpuid", CPUID_ADDR, 1],
        ["idcode", idcodeBaseForTarget(target), 1],
        ["uid", uidBaseForTarget(target), 3]
    ].filter(([, address]) => address);
}

function formatIdentityWord(value) {
    return (value >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

/**
 * Worker-side Near-DAP sampling session driving WS63 autonomous hardware-timer SWD sampling
 * (~1200 B unidirectional batches over SLE 4M + 2M UART) plus on-demand CMSIS-DAP SWD access.
 */
class NearDapSamplingSession {
    constructor(options = {}, handlers = {}) {
        this.options = options;
        this.handlers = handlers;
        this.clock = options.clock || SYSTEM_CLOCK;
        this.port = options.port || "";
        this.mode = options.mode || (options.wifi ? "wifi" : options.wireless === false ? "wired" : "sle");
        this.wifi = this.mode === "wifi";
        this.wireless = this.mode === "sle";
        this.peer = options.peer || "";
        this.peerSave = options.peerSave === true;
        this.wifiHost = options.wifiHost || "";
        this.wifiPort = Number(options.wifiPort) || DEFAULT_WIFI_PORT;
        this.highBaudrate = Number(options.highBaudrate) || 2000000;
        this.sleInterval = options.sleInterval;
        this.clockHz = Number(options.clockHz) > 0 ? Number(options.clockHz) : 8000000;
        this.unlimitedFrequencyHz =
            Number(options.unlimitedFrequencyHz) > 0
                ? Number(options.unlimitedFrequencyHz)
                : DEFAULT_UNLIMITED_FREQUENCY_HZ;
        this.memoryAp = Number.isInteger(options.memoryAp) ? options.memoryAp : 0;
        this.maxBatchBytes = Number(options.maxBatchBytes) || BIN_STREAM_DEFAULT_BATCH_BYTES;
        this.maxFlushMs = Number(options.maxFlushMs) || 20;
        this.target = options.target || "";
        this.targetCheck = options.targetCheck || null;
        this.transportFactory =
            options.transportFactory ||
            ((opts) => (opts.mode === "wifi" ? new NearDapWifiTransport(opts) : new NearDapTransport(opts)));

        this.capabilities = NEAR_DAP_CAPABILITIES;
        this.limits = NEAR_DAP_SAMPLING_LIMITS;
        this.server = null;

        this.transport = null;
        this.swd = null;
        this.statusInfo = null;
        this.identity = null;

        this._queue = Promise.resolve();
        this._plan = null;
        this._compiled = null;
        this._planError = null;
        this._delivery = null;
        this._stream = null;
        this._hostPollTimer = null;
        this._hostPolling = null;
        this._runtimePlans = new Map();
        this._pendingWrites = 0;
        this._keepaliveTimer = null;
        this._keepaliveInFlight = false;
        this._finalBatchWaiter = null;

        this._rateStartedAt = this._nowMs();
        this._rateBuckets = [];
        this._rateHead = 0;
        this._rateTotals = { frames: 0, graphFrames: 0, sidebarFrames: 0, bytes: 0 };
        this._frameHz = 0;
        this._graphHz = 0;
        this._sidebarHz = 0;
        this._bytesPerSecond = 0;
        this._missedDeadlines = 0;
        this._seqGaps = 0;
        this._overruns = 0;
        this._swdErrors = 0;
        this._ringDrops = 0;
        this._inlineWrites = 0;
        this._inlineMemOpSupported = false;
        this._activeClockHz = this.clockHz;
        this._consecSwdErrBatches = 0;
        this._swdRecoveryCount = 0;
        this._recoveringSwd = false;
        this._swdRecoveryExhausted = false;
        this._faultedStreamVars = new Set();
        this._maxStreamVars = STREAM_MAX_VARS;
        this._lastTargetStats = null;
        this._lastDeliveredUs = null;

        this.samplingEnabled = false;
        this.stopped = false;
        this.connectionFailed = false;
        this._pollFailureLocked = false;
        this._targetEpoch = 0;
        this._pauseReason = null;
        this._hostHold = false;
        this._deliveryHold = false;
        this._closeFailed = false;
    }

    get targetEpoch() {
        return this._targetEpoch;
    }

    get unlimitedActive() {
        return this._compiled?.unlimitedActive === true;
    }

    get canWrite() {
        return !!this.transport?.isOpen && !this.stopped && !this.connectionFailed;
    }

    _nowMs() {
        return this.clock.monotonicMs?.() ?? this.clock.now();
    }

    _enqueue(task) {
        const next = this._queue.then(task, task);
        this._queue = next.catch(() => {});
        return next;
    }

    _cancelHostPoll() {
        if (this._hostPollTimer !== null) {
            this.clock.cancel(this._hostPollTimer);
            this._hostPollTimer = null;
        }
        this._hostPolling = null;
    }

    _cancelKeepalive() {
        if (this._keepaliveTimer !== null) {
            this.clock.cancel(this._keepaliveTimer);
            this._keepaliveTimer = null;
        }
        this._keepaliveInFlight = false;
    }

    _startKeepalive(keepaliveMs, stream) {
        this._cancelKeepalive();
        if (!(keepaliveMs > 0) || !stream) return;
        const intervalMs = Math.max(500, Math.floor(keepaliveMs / 3));
        const scheduleNext = () => {
            if (this._stream !== stream || this.stopped || this.connectionFailed || !this.transport?.isOpen) return;
            this._keepaliveTimer = this.clock.schedule(async () => {
                this._keepaliveTimer = null;
                if (this._stream !== stream || this.stopped || this.connectionFailed || !this.transport?.isOpen) return;
                if (!this._keepaliveInFlight) {
                    this._keepaliveInFlight = true;
                    try {
                        if (this.wireless && typeof this.transport.queryStatus === "function") {
                            const updated = await this.transport.queryStatus();
                            if (updated && this._stream === stream) this.statusInfo = updated;
                        } else if (typeof this.transport.streamTargetStats === "function") {
                            const stats = await this.transport.streamTargetStats();
                            if (stats && this._stream === stream) this._lastTargetStats = stats;
                        }
                    } catch {
                        // Fatal transport errors surface through onFatalError; ignore transient keepalive noise.
                    } finally {
                        this._keepaliveInFlight = false;
                    }
                }
                scheduleNext();
            }, intervalMs);
        };
        scheduleNext();
    }

    setWatch(items, ramSectionRanges = [], delivery) {
        this.setSamplingPlan({ sidebarItems: items || [], ramSectionRanges, graphIntervalMs: 50 }, delivery);
    }

    setSamplingPlan(plan, delivery = this._delivery) {
        this._delivery = delivery;
        this._plan = plan || null;
        this._faultedStreamVars.clear();
        this._swdRecoveryCount = 0;
        this._consecSwdErrBatches = 0;
        this._swdRecoveryExhausted = false;
        this._compileSamplingPlan();
        if (!this.stopped && this.transport?.isOpen && this.samplingEnabled) {
            void this._reconfigureSampling();
        }
    }

    _isLegacyStopUnsafeFirmware() {
        if (this.wifi) return false;
        const features = this.statusInfo?.features || 0;
        return (features & FW_FEAT_WIRED_SESSION_PAUSE) !== 0 && (features & FW_FEAT_HIGH_RATE_STOP_SAFE) === 0;
    }

    _compileSamplingPlan() {
        const plan = this._plan;
        const frequencyHz =
            plan?.graphIntervalMs > 0 ? 1000 / Number(plan.graphIntervalMs) : this.options.frequencyHz || 30;
        const excluded = this._faultedStreamVars;
        const filterItems = (items) =>
            excluded.size ? (items || []).filter((item) => !excluded.has(item?.name)) : items || [];
        const compiled = compileNearDapPlan({
            graphItems: filterItems(plan?.graphItems),
            sidebarItems: filterItems(plan?.sidebarItems),
            frequencyHz,
            memoryAp: this.memoryAp,
            unlimited: plan?.unlimited === true,
            unlimitedFrequencyHz: this.unlimitedFrequencyHz,
            legacyStopSafe: this._isLegacyStopUnsafeFirmware(),
            maxVars: this._maxStreamVars,
            maxBatchBytes: this.maxBatchBytes,
            maxFlushMs: this.maxFlushMs
        });
        this._compiled = compiled.supported ? compiled : null;
        this._planError =
            compiled.supported || compiled.reason === "empty_plan"
                ? null
                : nearDapError(
                      "NEARDAP_UNSUPPORTED_PLAN",
                      `Near-DAP could not compile sampling plan (${compiled.reason})`,
                      { reason: compiled.reason }
                  );
        if (this._planError && this.samplingEnabled && this.transport?.isOpen) {
            this.handlers.onError?.(this._planError);
        }
    }

    setIntervalMs(intervalMs) {
        if (
            !this._plan ||
            !Number.isFinite(intervalMs) ||
            intervalMs <= 0 ||
            intervalMs === this._plan.graphIntervalMs
        ) {
            return;
        }
        this.setSamplingPlan({ ...this._plan, graphIntervalMs: intervalMs });
    }

    setSamplingEnabled(enabled, delivery = this._delivery) {
        this._delivery = delivery;
        const next = !!enabled && !this.stopped && !this.connectionFailed;
        if (this.samplingEnabled === next) return this.samplingEnabled;
        this.samplingEnabled = next;
        if (this.transport?.isOpen && !this.stopped) {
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
        this._runtimePlans.clear();
        return this._targetEpoch;
    }

    _staticOverflowCount(compiled) {
        if (!compiled?.hostItems?.length) return 0;
        let count = 0;
        for (const item of compiled.hostItems) {
            if (!item.runtimeLayout && !item.runtimeExpanded && !item.runtimeSeparateRead) count++;
        }
        return count;
    }

    _buildTelemetryMetrics() {
        return buildNearDapTelemetryMetrics(this);
    }

    stats() {
        const unlimited = this._plan?.unlimited === true;
        const unlimitedActive = this.unlimitedActive;
        const compiled = this._stream?.plan || this._compiled;
        const periodMs = compiled
            ? compiled.graphNames.length
                ? compiled.periodMs
                : SIDEBAR_INTERVAL_MS
            : this.options.intervalMs || 100;
        const now = this._nowMs();
        const staleMs = Math.max(RATE_WINDOW_MS, (compiled?.periodMs || 0) * 2.5);
        const stale =
            this._rateBuckets.length <= this._rateHead ||
            now - this._rateBuckets[this._rateBuckets.length - 1].t > staleMs;
        const graphHz = this.samplingEnabled && !stale && compiled?.graphNames.length ? this._graphHz : 0;
        const sidebarHz =
            this.samplingEnabled && !stale && compiled?.sidebarNames.length ? Math.min(20, this._sidebarHz) : 0;
        const bytesPerSecond = this.samplingEnabled && !stale ? this._bytesPerSecond : 0;
        return {
            backend: "near-dap",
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
                      graphTargetHz: unlimitedActive
                          ? compiled.sampleRateHz
                          : 1000 / (this._plan?.graphIntervalMs || 1000 / 30),
                      sidebarTargetHz: 20,
                      unlimited: unlimitedActive
                  }
                : undefined,
            targetIntervalMs: periodMs,
            effectiveIntervalMs: unlimitedActive ? 0 : periodMs,
            actualHz: compiled?.graphNames.length ? graphHz : sidebarHz,
            bytesPerSecond,
            p95DurationMs: 0,
            missedDeadlines: this._missedDeadlines,
            pauseReason: this.stopped ? "stopped" : this._pauseReason,
            adapterSpeedKhz: Math.round(this._activeClockHz / 1000),
            baseAdapterSpeedKhz: Math.round(this.clockHz / 1000),
            adaptiveSpeed: null,
            recoveringSampling: this._recoveringSwd,
            nearDapMaxItems: this._maxStreamVars,
            nearDapOverflowCount: this._staticOverflowCount(compiled),
            nearDapLink: this.statusInfo
                ? {
                      mode: this.mode,
                      wireless: this.wireless,
                      wifi: this.wifi,
                      wifiHost: this.wifi ? this.wifiHost : "",
                      wifiPort: this.wifi ? this.wifiPort : 0,
                      localMac: this.statusInfo.localMac,
                      peerMac: this.statusInfo.peerMac,
                      peerPinned: this.statusInfo.peerPinned === true,
                      pinnedMac: this.statusInfo.pinnedMac || "",
                      txPhy: this.statusInfo.txPhy,
                      mcs: this.statusInfo.mcs,
                      connIntervalMs: this.statusInfo.connIntervalMs,
                      baudrate: this.statusInfo.baudrate,
                      fwVersion: this.statusInfo.fwVersion || "",
                      gitSha: this.statusInfo.gitSha || "",
                      swdOwner: this.statusInfo.swdOwner || "NONE",
                      sleRssi: this.statusInfo.sleRssi ?? null,
                      wifiState: this.statusInfo.wifiState || "",
                      wifiRssi: this.statusInfo.wifiRssi ?? null,
                      features: this.statusInfo.features || 0,
                      maxStreamVars: this.statusInfo.maxStreamVars || this._maxStreamVars
                  }
                : null,
            nearDapStreamStats: {
                rxFrames: this.transport?.streamRxFrames || 0,
                rxBytes: this.transport?.streamRxBytes || 0,
                crcErrors: this.transport?.streamCrcErrors || 0,
                seqGaps: this._seqGaps,
                overruns: this._overruns,
                swdErrors: this._swdErrors,
                ringDrops: this._ringDrops,
                inlineWrites: this._inlineWrites,
                lastErrVarIdx: this._lastTargetStats?.lastErrVarIdx ?? null,
                lastErrAck: this._lastTargetStats?.lastErrAck ?? 0
            },
            telemetryMetrics: this._buildTelemetryMetrics()
        };
    }

    async start() {
        return this._enqueue(async () => {
            if (this.stopped) return false;
            const transport = this.transportFactory(
                this.wifi
                    ? {
                          mode: "wifi",
                          host: this.wifiHost,
                          port: this.wifiPort,
                          connectTimeoutMs: this.options.connectTimeoutMs,
                          ioTimeoutMs: this.options.ioTimeoutMs,
                          clock: this.clock,
                          socketFactory: this.options.socketFactory,
                          onStreamData: (seq, payload, rxMs) => this._handleStreamData(seq, payload, rxMs),
                          onFatalError: (error) => this._handleSessionFailure(error)
                      }
                    : {
                          mode: this.mode,
                          port: this.port,
                          wireless: this.wireless,
                          peer: this.peer,
                          peerSave: this.peerSave,
                          unpair: this.options.unpair,
                          highBaudrate: this.highBaudrate,
                          sleInterval: this.sleInterval,
                          linkWaitMs: this.options.linkWaitMs,
                          clock: this.clock,
                          portFactory: this.options.portFactory,
                          onStreamData: (seq, payload, rxMs) => this._handleStreamData(seq, payload, rxMs),
                          onFatalError: (error) => this._handleSessionFailure(error)
                      }
            );
            this.transport = transport;
            try {
                const status = await transport.open();
                this.statusInfo = status;
                if (
                    Number.isInteger(status?.maxStreamVars) &&
                    status.maxStreamVars >= 1 &&
                    status.maxStreamVars <= STREAM_MAX_VARS
                ) {
                    this._maxStreamVars = status.maxStreamVars;
                }
                this._inlineMemOpSupported = ((status?.features || 0) & FW_FEAT_STREAM_MEM_OP) !== 0;
                if (!status?.streamSupported && this.samplingEnabled) {
                    throw nearDapError(
                        "NEARDAP_UNSUPPORTED_FIRMWARE",
                        "Near-DAP firmware does not advertise autonomous streaming support (flag bit 7)",
                        { i18nKey: "neardap.firmwareUnsupported" }
                    );
                }
                this._activeClockHz = this.clockHz;
                this.swd = new NearDapSwd(transport);
                await this.swd.connect(this._activeClockHz, this.memoryAp);
                await this._checkTargetIdentity();
                this._compileSamplingPlan();
                if (this.samplingEnabled && this._compiled) {
                    await this._startSamplingLocked();
                }
                this.handlers.onConnectionConfirmed?.();
                return true;
            } catch (error) {
                this.connectionFailed = true;
                await this._closeTransport();
                throw error;
            }
        });
    }

    async _checkTargetIdentity() {
        const reads = identityReads(this.target);
        if (!reads.length) return;
        const identity = { cpuid: "", idcode: "", uid: "" };
        for (const [field, address, words] of reads) {
            try {
                const bytes = await this.swd.readMemory(address, words * 4, this.memoryAp);
                const parts = [];
                for (let w = 0; w < words; w++) parts.push(formatIdentityWord(bytes.readUInt32LE(w * 4)));
                identity[field] = parts.join("");
            } catch {
                // Optional identity registers may be absent on generic targets.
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
            if (!this.transport?.isOpen || this.stopped || this.connectionFailed) return;
            if (
                this.samplingEnabled &&
                [this._stream, this._hostPolling].some(
                    (entry) => entry && entry.plan === this._compiled && entry.delivery === this._delivery
                )
            ) {
                return;
            }
            // Hot-update host-polled items (e.g. expanding a nested runtime object) without restarting
            // an already-running hardware stream whose slot/rate configuration did not change.
            if (
                this.samplingEnabled &&
                this._compiled &&
                this._stream &&
                sameHardwareStreamConfig(this._stream.plan, this._compiled)
            ) {
                this._stream.plan = this._compiled;
                this._stream.delivery = this._delivery;
                this._syncHostPollingLocked(this._compiled);
                return;
            }
            this._cancelHostPoll();
            if (this._stream) {
                const switchingPlan = Boolean(
                    this.samplingEnabled && this._compiled && this._compiled !== this._stream.plan
                );
                await this._stopStreamLocked({ discardPending: switchingPlan });
            }
            if (this.samplingEnabled && this._compiled && !this.stopped) {
                await this._startSamplingLocked();
            } else if (this.samplingEnabled && this._planError && !this.stopped) {
                this.handlers.onError?.(this._planError);
            }
        }).catch((error) => this._handleSessionFailure(error));
    }

    _syncHostPollingLocked(plan, { coldStart = false } = {}) {
        if (!plan?.hostItems?.length || this.stopped || !this.samplingEnabled) {
            this._cancelHostPoll();
            return;
        }
        const signature = hostPollPlanSignature(plan);
        const prev = this._hostPolling;
        const unchanged = !!prev && prev.signature === signature;
        const prevByName = unchanged ? new Map(prev.watches.map((entry) => [entry.item.name, entry])) : null;
        const graph = new Set(plan.graphNames);
        const sidebar = new Set(plan.sidebarNames);
        this._cancelHostPoll();
        this._hostPolling = {
            plan,
            delivery: this._delivery,
            index: unchanged ? prev.index % plan.hostItems.length : 0,
            signature,
            watches: plan.hostItems.map((item) => {
                const prior = prevByName?.get(item.name);
                return {
                    item,
                    graphAt: graph.has(item.name) ? (prior ? prior.graphAt : 0) : Infinity,
                    sidebarAt: sidebar.has(item.name) ? (prior ? prior.sidebarAt : 0) : Infinity
                };
            })
        };
        if (unchanged) {
            const next = this._hostPolling.watches.reduce(
                (time, watch) => Math.min(time, watch.graphAt, watch.sidebarAt),
                Infinity
            );
            const floor = plan.streamVars.length ? HOST_POLL_HYBRID_INTERVAL_MS : 10;
            this._scheduleHostPoll(Math.max(0, Number.isFinite(next) ? next - this._nowMs() : floor));
            return;
        }
        const initialDelay = coldStart && plan.streamVars.length ? HOST_POLL_INITIAL_HYBRID_DELAY_MS : 0;
        this._scheduleHostPoll(initialDelay);
    }

    async _startSamplingLocked() {
        let plan = this._compiled;
        if (!plan || this.stopped || this.connectionFailed) return;
        if (plan.streamVars.length) {
            await this._startStreamLocked(plan);
            plan = this._compiled;
        } else {
            this._resetThroughput();
        }
        if (plan?.hostItems.length && !this.stopped && this.samplingEnabled && this._compiled === plan) {
            this._syncHostPollingLocked(plan, { coldStart: true });
        }
    }

    async _startStreamLocked(plan = this._compiled, { preserveThroughput = false } = {}) {
        if (!plan || !plan.streamVars.length || !this.transport?.isOpen || this.stopped) return;
        if (!this.statusInfo?.streamSupported) {
            throw nearDapError(
                "NEARDAP_UNSUPPORTED_FIRMWARE",
                "Near-DAP firmware does not support onboard autonomous streaming",
                { i18nKey: "neardap.firmwareUnsupported" }
            );
        }
        const delivery = this._delivery;
        if (!preserveThroughput) this._resetThroughput();

        const keepaliveMs = resolveStreamKeepaliveMs(this);
        const enableSkipSwdErr =
            this.options.skipSwdErr === true ||
            (this.options.skipSwdErr !== false && ((this.statusInfo?.features || 0) & FW_FEAT_STREAM_MEM_OP) !== 0);
        let activePlan = plan;
        let startRsp;
        while (true) {
            // Preserve the already-attached SWD session (and its idle_cycles setting) instead of
            // forcing AUTO_ATTACH, which legacy firmware used to reset idle_cycles back to 0.
            let flags = STREAM_FLAG_KEEP_CONNECTED;
            if (!this.swd?.connected) flags |= STREAM_FLAG_AUTO_ATTACH;
            if (activePlan.useDeltaTs) flags |= STREAM_FLAG_DELTA_TS;
            if (enableSkipSwdErr) flags |= STREAM_FLAG_SKIP_SWD_ERR;
            try {
                startRsp = await this.transport.streamStart(activePlan.streamVars, activePlan.sampleRateHz, {
                    swdClockHz: this._activeClockHz,
                    flags,
                    maxBatchBytes: activePlan.maxBatchBytes,
                    maxFlushMs: activePlan.maxFlushMs,
                    apIndex: this.memoryAp,
                    cswBase: this.swd?.cswBase || 0,
                    keepaliveMs,
                    resetCounters: !preserveThroughput
                });
                break;
            } catch (error) {
                const nextCap =
                    error?.code === "NEARDAP_STATUS" && error.status === STREAM_STATUS_PARAM_ERR
                        ? STREAM_VAR_FALLBACK_CAPS.find(
                              (cap) => cap < this._maxStreamVars && cap < activePlan.streamVars.length
                          )
                        : undefined;
                if (!nextCap || this.stopped || !this.transport?.isOpen) throw error;
                this._maxStreamVars = nextCap;
                this._compileSamplingPlan();
                if (!this._compiled?.streamVars?.length) return;
                activePlan = this._compiled;
            }
        }

        this._consecSwdErrBatches = 0;
        this.swd?.invalidateCache();
        this._stream = {
            plan: activePlan,
            delivery,
            sessionId: startRsp.sessionId,
            startRsp,
            keepaliveMs,
            sync: {
                probeBaseUs: null,
                hostBaseMs: null,
                lastDeliveredUs: this._lastDeliveredUs,
                lastFrameSeq: null,
                lastEndSampleIdx: null
            }
        };
        if (keepaliveMs > 0) this._startKeepalive(keepaliveMs, this._stream);
    }

    async _stopStreamLocked({ discardPending = false, drainTimeoutMs = DRAIN_FINAL_TIMEOUT_MS } = {}) {
        this._cancelKeepalive();
        const active = this._stream;
        if (!active || !this.transport?.isOpen) {
            this._stream = null;
            return null;
        }
        let finalReceived = false;
        let resolveFinal = null;
        if (!discardPending) {
            active.stopDeliveryCutoffMs = this._nowMs() + STOP_DELIVERY_CUTOFF_MS;
            this._finalBatchWaiter = {
                sessionId: active.sessionId,
                onFinal: () => {
                    finalReceived = true;
                    resolveFinal?.();
                }
            };
        } else {
            this._stream = null;
        }

        let targetStats = null;
        try {
            targetStats = await this.transport.streamStop();
            this._lastTargetStats = targetStats;
            if (!discardPending && !finalReceived) {
                await new Promise((resolve) => {
                    const finish = () => resolve(undefined);
                    const timer = this.clock.schedule(() => {
                        resolveFinal = null;
                        finish();
                    }, drainTimeoutMs);
                    resolveFinal = () => {
                        this.clock.cancel(timer);
                        resolveFinal = null;
                        finish();
                    };
                });
            }
        } finally {
            this._finalBatchWaiter = null;
            this._stream = null;
            this.swd?.invalidateCache();
        }
        return targetStats;
    }

    _handleStreamData(_seq, payload, _rxMs) {
        const stream = this._stream;
        if (!stream || this.connectionFailed) return;
        let batch;
        try {
            batch = parseStreamBatch(payload, stream.plan.varSizes);
        } catch {
            return;
        }
        if (batch.sessionId !== stream.sessionId) return;
        if (stream.stopDeliveryCutoffMs !== undefined && this._nowMs() > stream.stopDeliveryCutoffMs) {
            if (batch.isFinal && this._finalBatchWaiter?.sessionId === batch.sessionId) {
                this._finalBatchWaiter.onFinal();
            }
            return;
        }
        if (this._hostHold && !batch.isFinal && stream.sync.probeBaseUs !== null) {
            // Host consumption is backed up during autonomous unlimited streaming: skip enqueuing new
            // batches so Worker backlog stays bounded (~100 ms) instead of building multi-second lag.
            stream.sync.lastFrameSeq = batch.frameSeq;
            return;
        }

        const hostNowMs = this.clock.sampleNow?.() ?? this.clock.now();
        const decoded = decodeStreamBatchToFrames(batch, stream.plan, stream.sync, hostNowMs);
        this._lastDeliveredUs = stream.sync.lastDeliveredUs;

        if (batch.hadOverrun) {
            this._overruns++;
            this._missedDeadlines++;
        }
        if (batch.hadRingDrop) {
            this._ringDrops++;
        }
        if (batch.hadSwdError) {
            this._swdErrors++;
            this._consecSwdErrBatches++;
            if (this._consecSwdErrBatches >= SWD_ERR_RECOVERY_THRESHOLD && !this._recoveringSwd) {
                if (this._swdRecoveryCount < MAX_SWD_RECOVERIES) {
                    this._recoveringSwd = true;
                    void this._recoverSwdStream(stream);
                } else if (!this._swdRecoveryExhausted) {
                    this._swdRecoveryExhausted = true;
                    this.handlers.onError?.(
                        nearDapError(
                            "NEARDAP_SWD_FAULT",
                            `Near-DAP SWD read errors persist at ${Math.round(this._activeClockHz / 1000)} kHz`
                        )
                    );
                }
            }
        } else {
            this._consecSwdErrBatches = 0;
            this._swdRecoveryExhausted = false;
        }
        for (const gap of decoded.gaps) {
            if (gap.reason === "neardap_frame_loss") this._seqGaps++;
            if (gap.droppedFrames) this._missedDeadlines += gap.droppedFrames;
            this.handlers.onSampleGap?.(gap, stream.delivery);
        }
        if (batch.hadRingDrop && !decoded.gaps.length) {
            this.handlers.onSampleGap?.(
                { reason: "neardap_ring_drop", droppedFrames: 0, t: hostNowMs },
                stream.delivery
            );
        }

        this._updateThroughput(batch.rawLen, decoded.frames.length, decoded.graphFrames, decoded.sidebarFrames);
        this._deliverFrames(decoded.frames, stream.plan, stream.delivery);

        if (batch.isFinal && this._finalBatchWaiter?.sessionId === batch.sessionId) {
            this._finalBatchWaiter.onFinal();
        }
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

    _resetThroughput() {
        this._rateStartedAt = this._nowMs();
        this._rateBuckets = [];
        this._rateHead = 0;
        this._rateTotals = { frames: 0, graphFrames: 0, sidebarFrames: 0, bytes: 0 };
        this._frameHz = 0;
        this._graphHz = 0;
        this._sidebarHz = 0;
        this._bytesPerSecond = 0;
    }

    _updateThroughput(frameBytes, frames, graphFrames, sidebarFrames) {
        const now = this._nowMs();
        const buckets = this._rateBuckets;
        const totals = this._rateTotals;
        buckets.push({ t: now, frames, graphFrames, sidebarFrames, bytes: frameBytes });
        totals.frames += frames;
        totals.graphFrames += graphFrames;
        totals.sidebarFrames += sidebarFrames;
        totals.bytes += frameBytes;

        // Retain the newest bucket at or before `now - RATE_WINDOW_MS` as the exact monotonic anchor so
        // the denominator is the real elapsed span (now - anchor.t) rather than a fixed 1000 ms, preventing
        // fixed-size batches (e.g. 196 samples) from quantizing into two oscillating multiples.
        const cutoff = now - RATE_WINDOW_MS;
        while (this._rateHead + 1 < buckets.length && buckets[this._rateHead + 1].t <= cutoff) {
            const old = buckets[this._rateHead++];
            totals.frames -= old.frames;
            totals.graphFrames -= old.graphFrames;
            totals.sidebarFrames -= old.sidebarFrames;
            totals.bytes -= old.bytes;
        }
        if (this._rateHead >= 64 && this._rateHead * 2 >= buckets.length) {
            this._rateBuckets = buckets.slice(this._rateHead);
            this._rateHead = 0;
        }

        const count = this._rateBuckets.length - this._rateHead;
        const anchor = this._rateBuckets[this._rateHead];
        if (count >= 2 && now - anchor.t >= RATE_WARMUP_MS) {
            const spanMs = now - anchor.t;
            const scale = 1000 / spanMs;
            this._frameHz = (totals.frames - anchor.frames) * scale;
            this._graphHz = (totals.graphFrames - anchor.graphFrames) * scale;
            this._sidebarHz = (totals.sidebarFrames - anchor.sidebarFrames) * scale;
            this._bytesPerSecond = Math.round((totals.bytes - anchor.bytes) * scale);
            return;
        }
        const elapsedMs = now - this._rateStartedAt;
        if (elapsedMs >= RATE_WARMUP_MS) {
            const scale = 1000 / elapsedMs;
            this._frameHz = totals.frames * scale;
            this._graphHz = totals.graphFrames * scale;
            this._sidebarHz = totals.sidebarFrames * scale;
            this._bytesPerSecond = Math.round(totals.bytes * scale);
        }
    }

    _scheduleHostPoll(delayMs) {
        const polling = this._hostPolling;
        if (!polling || this.stopped || !this.samplingEnabled || this._compiled !== polling.plan) return;
        this._hostPollTimer = this.clock.schedule(() => {
            this._hostPollTimer = null;
            void this._enqueue(() => this._pollHostLocked(polling)).catch((error) => this._handleSessionFailure(error));
        }, delayMs);
    }

    async _pollHostLocked(polling) {
        const { plan, watches, delivery } = polling;
        const current = () =>
            this._hostPolling === polling && !this.stopped && this.samplingEnabled && this._compiled === plan;
        if (!current() || !this.transport?.isOpen) return;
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
            if (this._pendingWrites > 0) {
                this._scheduleHostPoll(HOST_POLL_WRITE_YIELD_MS);
                return;
            }
            polling.index = (due.at(-1).index + 1) % watches.length;
            const hybrid = plan.streamVars.length > 0;
            const cycleBudgetMs = hybrid ? HOST_POLL_HYBRID_BUDGET_MS : HOST_POLL_BUDGET_MS;
            await this._withSwdBus(
                async () => {
                    const samples = [];
                    const epoch = this.targetEpoch;
                    const readStart = this._nowMs();
                    const guard = () => {
                        if (!current())
                            throw Object.assign(new Error("Sampling plan changed"), { code: "LIVE_READ_CANCELLED" });
                        this._assertReadCurrent(epoch, readStart + cycleBudgetMs);
                    };
                    const budget = this._runtimeReadBudget(cycleBudgetMs);
                    const minInterval = hybrid ? HOST_POLL_HYBRID_INTERVAL_MS : SIDEBAR_INTERVAL_MS;
                    let sampleBytes = 0;
                    let hasGraph = false;
                    let hasSidebar = false;
                    for (const { watch, graph, sidebar } of due) {
                        if (this._pendingWrites > 0 && samples.length > 0) break;
                        if (graph) watch.graphAt = readStart + Math.max(minInterval, plan.graphPeriodMs);
                        if (sidebar) watch.sidebarAt = readStart + minInterval;
                        const item = watch.item;
                        try {
                            guard();
                            if (!item.runtimeLayout && item.size > HOST_POLL_BYTES) {
                                throw Object.assign(new Error("Variable exceeds Near-DAP host poll byte budget"), {
                                    code: "LIVE_READ_BUDGET_EXCEEDED"
                                });
                            }
                            const sample = item.runtimeLayout
                                ? await this._readRuntimeObject(item, guard, budget)
                                : await this._readStaticItem(item, guard);
                            sampleBytes += sample.bytes?.length || item.size || 0;
                            if (graph) hasGraph = true;
                            if (sidebar) hasSidebar = true;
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
                    if (!hybrid) {
                        this._updateThroughput(sampleBytes, 1, hasGraph ? 1 : 0, hasSidebar ? 1 : 0);
                    }
                    const t = this._nextSampleTimeMs();
                    this._deliverFrames([{ t, samples }], plan, delivery);
                },
                { hybridPoll: hybrid }
            );
        }
        if (current()) {
            const next = watches.reduce((time, watch) => Math.min(time, watch.graphAt, watch.sidebarAt), Infinity);
            const floor = plan.streamVars.length ? HOST_POLL_HYBRID_INTERVAL_MS : 10;
            this._scheduleHostPoll(Math.max(floor, next - this._nowMs()));
        }
    }

    _nextSampleTimeMs() {
        const rawUs = BigInt(Math.round((this.clock.sampleNow?.() ?? this.clock.now()) * 1000));
        this._lastDeliveredUs =
            this._lastDeliveredUs === null || rawUs > this._lastDeliveredUs ? rawUs : this._lastDeliveredUs + 1n;
        return Number(this._lastDeliveredUs) / 1000;
    }

    async _recoverSwdStream(failedStream) {
        return this._enqueue(async () => {
            try {
                if (
                    this.stopped ||
                    this.connectionFailed ||
                    !this.samplingEnabled ||
                    this._stream !== failedStream ||
                    !this.transport?.isOpen
                ) {
                    return;
                }
                this._swdRecoveryCount++;
                const stopStats = await this._stopStreamLocked({ discardPending: true });

                if (this._activeClockHz > SWD_SAFE_STEPDOWN_HZ) {
                    this._activeClockHz = SWD_SAFE_STEPDOWN_HZ;
                } else if (this._swdRecoveryCount >= 2 && this._activeClockHz > 1000000) {
                    const halvedMhz = Math.max(1, Math.floor(this._activeClockHz / 2000000));
                    this._activeClockHz = halvedMhz * 1000000;
                }

                await this.swd.connect(this._activeClockHz, this.memoryAp);

                const badSlots = new Set();
                const slotOrder = resolveSwdFaultSlotOrder(
                    failedStream.plan.streamVars.length,
                    stopStats?.lastErrVarIdx
                );
                for (const i of slotOrder) {
                    const slot = failedStream.plan.streamVars[i];
                    try {
                        await this.swd.readMemory(slot.addr, slot.size, this.memoryAp);
                    } catch (error) {
                        if (error?.code === "NEARDAP_SWD_FAULT") {
                            badSlots.add(i);
                            await this.swd.clearStickyErrors().catch(() => {});
                        } else {
                            throw error;
                        }
                    }
                }

                const badReads = [];
                if (badSlots.size) {
                    for (const read of failedStream.plan.reads) {
                        for (let idx = read.first; idx < read.end; idx++) {
                            if (badSlots.has(idx)) {
                                badReads.push(read);
                                break;
                            }
                        }
                    }
                }

                if (badReads.length) {
                    const summary = badReads
                        .map((read) => `${read.name} @ 0x${(read.address >>> 0).toString(16).toUpperCase()}`)
                        .join(", ");
                    const ackSuffix = stopStats?.lastErrAck ? ` (ACK=${stopStats.lastErrAck})` : "";
                    for (const read of badReads) this._faultedStreamVars.add(read.name);
                    const hasHealthy = badReads.length < failedStream.plan.reads.length;
                    this.handlers.onError?.(
                        nearDapError(
                            "NEARDAP_SWD_FAULT",
                            hasHealthy
                                ? `Near-DAP SWD fault reading ${summary}${ackSuffix}; excluded so other variables keep streaming`
                                : `Near-DAP SWD fault reading ${summary}${ackSuffix}`,
                            { lastErrVarIdx: stopStats?.lastErrVarIdx ?? null, lastErrAck: stopStats?.lastErrAck ?? 0 }
                        )
                    );
                    const t = this._nextSampleTimeMs();
                    this._deliverFrames(
                        [
                            {
                                t,
                                samples: badReads.map((read) => ({
                                    name: read.name,
                                    bytes: null,
                                    failed: true,
                                    graph: read.graphDiv > 0,
                                    sidebar: read.sidebarDiv > 0
                                }))
                            }
                        ],
                        failedStream.plan,
                        failedStream.delivery
                    );
                    this._compileSamplingPlan();
                    if (hasHealthy && this._compiled && !this.stopped && this.samplingEnabled) {
                        this._cancelHostPoll();
                        this._swdRecoveryCount = 0;
                        await this._startSamplingLocked();
                    } else {
                        this._swdRecoveryExhausted = true;
                    }
                    return;
                }

                if (this._compiled === failedStream.plan && !this.stopped && this.samplingEnabled) {
                    await this._startStreamLocked(this._compiled, { preserveThroughput: true });
                }
            } finally {
                this._consecSwdErrBatches = 0;
                this._recoveringSwd = false;
            }
        }).catch((error) => this._handleSessionFailure(error));
    }

    async _withSwdBus(task, { hybridPoll = false } = {}) {
        const wasStreaming = !!this._stream;
        const streamPlan = this._stream?.plan || null;
        const streamDelivery = this._stream?.delivery;
        let gapStartT = null;
        if (wasStreaming) {
            const drainTimeoutMs =
                hybridPoll && !this.wireless && !this.wifi ? WIRED_HYBRID_DRAIN_TIMEOUT_MS : DRAIN_FINAL_TIMEOUT_MS;
            await this._stopStreamLocked({ discardPending: false, drainTimeoutMs });
            gapStartT =
                this._lastDeliveredUs !== null
                    ? Number(this._lastDeliveredUs) / 1000
                    : (this.clock.sampleNow?.() ?? this.clock.now());
        }
        let taskResult;
        let taskError = null;
        let hasError = false;
        try {
            if (!this.swd?.connected) {
                await this.swd.connect(this._activeClockHz, this.memoryAp);
            } else {
                this.swd.invalidateCache();
            }
            taskResult = await task();
        } catch (error) {
            taskError = error;
            hasError = true;
        }
        if (
            wasStreaming &&
            !this.stopped &&
            !this.connectionFailed &&
            this.samplingEnabled &&
            this._compiled === streamPlan
        ) {
            try {
                await this._startStreamLocked(streamPlan, { preserveThroughput: true });
                const gapEndT = Math.max(gapStartT ?? 0, this.clock.sampleNow?.() ?? this.clock.now());
                this.handlers.onSampleGap?.(
                    { startT: gapStartT ?? gapEndT, endT: gapEndT, reason: "neardap_swd_bus_pause" },
                    streamDelivery
                );
            } catch (resumeError) {
                // Never overwrite a completed task result (e.g. writeAndVerify) or its original failure.
                this._handleSessionFailure(resumeError);
            }
        }
        if (hasError) throw taskError;
        return taskResult;
    }

    _assertReadCurrent(epoch, deadline) {
        if (!this.transport?.isOpen || this.stopped || this.connectionFailed || this.targetEpoch !== epoch) {
            throw Object.assign(new Error("Near-DAP target changed during the read"), { code: "DEBUG_STATE_CHANGED" });
        }
        if (this._nowMs() > deadline) {
            throw Object.assign(new Error("Near-DAP read exceeded its time budget"), {
                code: "LIVE_READ_BUDGET_EXCEEDED"
            });
        }
    }

    _runtimeReadBudget(timeoutMs, startedAt = this.clock.now()) {
        return { bytes: 0, commands: 0, deadline: startedAt + Math.min(MAX_DEBUG_CYCLE_MS, timeoutMs) };
    }

    async _readStaticItem(item, guard) {
        guard();
        try {
            const bytes = await this.swd.readMemory(item.address, item.size, this.memoryAp);
            guard();
            return { name: item.name, bytes };
        } catch (error) {
            if (error.code === "NEARDAP_SWD_FAULT") return { name: item.name, bytes: null };
            throw error;
        }
    }

    async _readRuntimeObject(item, guard, budget) {
        return sampleNearDapRuntimeObject({
            swd: this.swd,
            memoryAp: this.memoryAp,
            clock: this.clock,
            runtimePlans: this._runtimePlans,
            item,
            guard,
            budget
        });
    }

    async readOnce(items = [], timeoutMs = 2500) {
        if (!Array.isArray(items) || !items.length) return [];
        const epoch = this.targetEpoch;
        const deadline = this._nowMs() + timeoutMs;
        const guard = () => this._assertReadCurrent(epoch, deadline);
        return this._enqueue(() =>
            this._withSwdBus(async () => {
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
                    ) {
                        throw nearDapError("NEARDAP_INVALID_ARG", "Invalid Near-DAP read range");
                    }
                    total += item.size;
                }
                if (total > MAX_COMPOSITE_BYTES) {
                    throw Object.assign(new Error("Near-DAP read exceeds the byte budget"), {
                        code: "LIVE_READ_BUDGET_EXCEEDED"
                    });
                }
                const t = this.clock.now();
                const budget = this._runtimeReadBudget(timeoutMs, t);
                const samples = [];
                for (const item of items) {
                    if (!item.runtimeLayout) {
                        samples.push({ ...(await this._readStaticItem(item, guard)), t });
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
            })
        );
    }

    async readDescriptor(address, size) {
        const samples = await this.readOnce([{ name: "descriptor", address, size }], 1000);
        const sample = Array.isArray(samples) ? samples[0] : null;
        if (!sample?.bytes) throw nearDapError("NEARDAP_SWD_FAULT", "Descriptor read failed");
        return sample.bytes;
    }

    async writeAndVerify(items = [], timeoutMs = 5000, preconditions = [], expectedTargetEpoch, sidebarGuard) {
        if (!Array.isArray(items) || !items.length) return { before: [], after: [], halted: false };
        const plan = validateWriteItems(items);
        validateWritePreconditions(preconditions, items);
        const requestEpoch = expectedTargetEpoch ?? this.targetEpoch;
        const deadline = this._nowMs() + timeoutMs;
        const assertCurrent = () => {
            if (!this.transport?.isOpen || this.stopped || requestEpoch !== this.targetEpoch) {
                throw Object.assign(new Error("Near-DAP write plan belongs to an old target generation"), {
                    code: "WRITE_TARGET_CHANGED"
                });
            }
            assertSidebarWriteCurrent(sidebarGuard);
            if (this._nowMs() > deadline) {
                throw Object.assign(new Error("Near-DAP write transaction exceeded its time budget"), {
                    code: "LIVE_WRITE_BUDGET_EXCEEDED"
                });
            }
        };

        this._pendingWrites++;
        try {
            return await this._enqueue(async () => {
                if (canUseInlineStreamWrite(this, plan, preconditions)) {
                    const inlineMem = createInlineStreamMemory(this.transport, this.memoryAp);
                    try {
                        const res = await executeWriteTransaction({
                            plan,
                            preconditions,
                            readMemory: inlineMem.readMemory,
                            writeMemory: inlineMem.writeMemory,
                            assertCurrent,
                            clock: this.clock
                        });
                        this._inlineWrites++;
                        return { ...res, inline: true };
                    } catch (error) {
                        if (!isInlineUnsupportedError(error)) throw error;
                        this._inlineMemOpSupported = false;
                    }
                }
                return this._withSwdBus(() =>
                    executeWriteTransaction({
                        plan,
                        preconditions,
                        readMemory: (address, size) => this.swd.readMemory(address, size, this.memoryAp),
                        writeMemory: (address, bytes) => this.swd.writeMemory(address, bytes, this.memoryAp),
                        assertCurrent,
                        clock: this.clock
                    })
                );
            });
        } finally {
            this._pendingWrites = Math.max(0, this._pendingWrites - 1);
        }
    }

    async peripheralTransaction(request, timeoutMs = 5000) {
        const { reads, writes, endian } = validatePeripheralRequest(request);
        if (endian !== "little") {
            throw Object.assign(new Error("Near-DAP peripheral access requires a little-endian target"), {
                code: "PERIPHERAL_ACCESS_UNSUPPORTED"
            });
        }
        const epoch = request.expectedTargetEpoch ?? this.targetEpoch;
        const deadline = this._nowMs() + Math.min(Math.max(Number(timeoutMs) || 5000, 1), 5000);
        return this._enqueue(() =>
            this._withSwdBus(async () => {
                const check = () => this._assertReadCurrent(epoch, deadline);
                const output = { reads: [], writes: [] };
                let attempted = null;
                let acknowledged = false;
                try {
                    check();
                    for (const item of reads) {
                        check();
                        const bytes = await this.swd.readMemory(item.address, item.size, this.memoryAp);
                        output.reads.push(Array.from(bytes));
                    }
                    for (const item of writes) {
                        check();
                        const before = Array.from(await this.swd.readMemory(item.address, item.size, this.memoryAp));
                        if (before.some((b, idx) => b !== item.expected[idx])) {
                            throw Object.assign(new Error("Peripheral register changed before writing"), {
                                code: "PERIPHERAL_VALUE_CHANGED"
                            });
                        }
                        check();
                        attempted = item.address;
                        acknowledged = false;
                        await this.swd.writeMemory(item.address, Buffer.from(item.bytes), this.memoryAp);
                        acknowledged = true;
                        const write = { bytesWritten: item.size };
                        output.writes.push(write);
                        check();
                        try {
                            write.readBack = Array.from(
                                await this.swd.readMemory(item.address, item.size, this.memoryAp)
                            );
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
            })
        );
    }

    _swdCoreMemory(epoch, timeoutMs) {
        return createSwdCoreMemory(this, epoch, timeoutMs);
    }

    async readChipInfo() {
        const epoch = this.targetEpoch;
        return this._enqueue(() =>
            this._withSwdBus(async () => {
                const info = await readChipInfoXrDap(this._swdCoreMemory(epoch, 2500), {
                    target: this.target,
                    clockHz: this.clockHz,
                    canWrite: this.canWrite
                });
                return {
                    ...info,
                    probeName: this.wifi ? "Near-DAP (Wi-Fi)" : this.wireless ? "Near-DAP (SLE)" : "Near-DAP (Wired)"
                };
            })
        );
    }

    readChip() {
        return this.readChipInfo();
    }

    readFaultInfo() {
        const epoch = this.targetEpoch;
        return this._enqueue(() =>
            this._withSwdBus(() => readFaultInfoXrDap(this._swdCoreMemory(epoch, 2500), this.canWrite))
        );
    }

    controlTarget(action) {
        const epoch = this.targetEpoch;
        return this._enqueue(() =>
            this._withSwdBus(async () => {
                try {
                    return await controlCortexM(this._swdCoreMemory(epoch, 2500), action);
                } finally {
                    this.invalidateTarget();
                }
            })
        );
    }

    _handleSessionFailure(error) {
        if (this.stopped || this.connectionFailed) return;
        this.connectionFailed = true;
        this._pollFailureLocked = true;
        this.samplingEnabled = false;
        this._cancelHostPoll();
        this._cancelKeepalive();
        this._stream = null;
        this.handlers.onDisconnect?.(error);
    }

    async _closeTransport() {
        const transport = this.transport;
        this.transport = null;
        this.swd = null;
        this._runtimePlans.clear();
        if (transport) {
            try {
                await transport.close();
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
        this._cancelHostPoll();
        this._cancelKeepalive();
        return this._enqueue(async () => {
            let streamStopFailed = false;
            try {
                if (this._stream) {
                    try {
                        await this._stopStreamLocked({ discardPending });
                    } catch {
                        streamStopFailed = true;
                    }
                }
                if (this.swd?.connected && !streamStopFailed) {
                    await this.swd.disconnect().catch(() => {});
                }
            } finally {
                await this._closeTransport();
            }
            return !this._closeFailed;
        });
    }
}

module.exports = { NearDapSamplingSession, NEAR_DAP_SAMPLING_LIMITS, NEAR_DAP_CAPABILITIES };
