"use strict";

const { runtimeDiagnostic } = require("./services/runtimeObjectReader");
const { SYSTEM_CLOCK } = require("./samplingClock");
const { NearDapTransport, nearDapError } = require("./nearDapTransport");
const { NearDapWifiTransport } = require("./nearDapWifiTransport");
const { CmsisDapSwd } = require("./hardware/cmsisDapSwd");
const { StreamLivenessWatchdog, LINK_WAIT_TIMEOUT_MS, LINK_POLL_INTERVAL_MS } = require("./sampling/streamWatchdog");
const { SlidingWindowThroughput, MonotonicSampleClock } = require("./sampling/streamThroughput");
const {
    BIN_STREAM_DEFAULT_BATCH_BYTES,
    DEFAULT_SLE_INTERVAL,
    DEFAULT_WIFI_PORT,
    FW_FEAT_STREAM_MEM_BATCH,
    FW_FEAT_STREAM_MEM_OP,
    STREAM_FLAG_AUTO_ATTACH,
    STREAM_FLAG_AUTO_MAX_RATE,
    STREAM_FLAG_DELTA_TS,
    STREAM_FLAG_ISOLATE_FAULT,
    STREAM_FLAG_KEEP_CONNECTED,
    STREAM_FLAG_SKIP_SWD_ERR,
    STREAM_MAX_VARS,
    STREAM_STATUS_OK,
    parseStreamBatch
} = require("./nearDapProtocol");
const {
    buildNearDapTelemetryMetrics,
    canUseInlineStreamWrite,
    createInlineStreamMemory,
    createSwdCoreMemory,
    executeInlineHybridPoll,
    executePeripheralTransaction,
    executeWriteTransaction,
    hostPollPlanSignature,
    isInlineUnsupportedError,
    resolveStreamKeepaliveMs,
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
const { validateWritePreconditions } = require("./writePreconditions");
const { assertSidebarWriteCurrent } = require("./writeAccess");
const {
    controlCortexM,
    readChipInfo,
    readFaultInfo,
    identityReads,
    formatIdentityWord
} = require("./hardware/cortexMCore");
const { normalizeSamplingLimits, normalizeSessionCapabilities } = require("./backends/contract");

const HOST_POLL_ITEMS = 8;
const HOST_POLL_BYTES = 16 * 1024;
const HOST_POLL_BUDGET_MS = 500;
const HOST_POLL_HYBRID_BUDGET_MS = 180;
const HOST_POLL_HYBRID_INTERVAL_MS = 500;
const HOST_POLL_INITIAL_HYBRID_DELAY_MS = 25;
const HOST_POLL_WRITE_YIELD_MS = 25;
// TCP and serial parsers can dispatch an entire read before the START promise resumes.
// Bound this short-lived queue even if unsolicited data arrives without a reply.
const MAX_START_BATCHES = 2048;
const DRAIN_FINAL_TIMEOUT_MS = 120;
const WIRED_HYBRID_DRAIN_TIMEOUT_MS = 40;
const STOP_DELIVERY_CUTOFF_MS = 300;
const RATE_WINDOW_MS = 1000;

function nearDapSwdError(code, message, extra = {}) {
    const mapped =
        code === "SWD_FAULT"
            ? "NEARDAP_SWD_FAULT"
            : code?.startsWith("SWD_")
              ? `NEARDAP_${code.slice(4)}`
              : code || "NEARDAP_STATUS";
    return nearDapError(mapped, message, { retryable: false, ...extra });
}

// Keep the compiled plan's identity for reconfiguration and SWD resume checks.
function streamDecodePlan(plan, startRsp) {
    if (plan.autoMaxRate && startRsp?.actualRateHz > 0) {
        const actualHz = startRsp.actualRateHz;
        const sidebarHz = 1000 / SIDEBAR_INTERVAL_MS;
        const nextSidebarDiv = Math.max(1, Math.round(actualHz / sidebarHz));
        return {
            ...plan,
            periodMs: 1000 / actualHz,
            reads: plan.reads.map((read) => ({
                ...read,
                sidebarDiv: read.inSidebar ? nextSidebarDiv : 0
            }))
        };
    }

    return plan;
}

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
        this._startingBatches = null;
        this._discardPending = false;
        this._hostPollTimer = null;
        this._hostPolling = null;
        this._runtimePlans = new Map();
        this._pendingWrites = 0;
        this._watchdog = new StreamLivenessWatchdog({
            clock: this.clock,
            isCurrent: (stream) =>
                this._stream === stream &&
                !this.stopped &&
                !this.connectionFailed &&
                this.samplingEnabled &&
                Boolean(this.transport?.isOpen),
            runKeepalive: (stream) => this._runWatchdogKeepalive(stream),
            recover: (stream, reason, exhausted) => this._runWatchdogRecovery(stream, reason, exhausted),
            onFatal: (error) => this._handleSessionFailure(error)
        });
        this._finalBatchWaiter = null;

        this._throughput = new SlidingWindowThroughput(() => this._nowMs(), { windowMs: RATE_WINDOW_MS });
        this._sampleClock = new MonotonicSampleClock(this.clock);
        this._missedDeadlines = 0;
        this._seqGaps = 0;
        this._overruns = 0;
        this._swdErrors = 0;
        this._ringDrops = 0;
        this._inlineWrites = 0;
        this._inlineMemOpSupported = false;
        this._inlineMemBatchSupported = false;
        this._activeClockHz = this.clockHz;
        this._faultedStreamVars = new Set();
        this._faultedVarMask = 0n;
        this._maxStreamVars = STREAM_MAX_VARS;
        this._lastTargetStats = null;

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

    /**
     * @template T
     * @param {() => Promise<T>} task
     * @returns {Promise<T>}
     */
    _enqueue(task) {
        const next = this._queue.then(task, task);
        this._queue = next.then(
            () => undefined,
            () => undefined
        );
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
        this._watchdog.stop();
    }

    setWatch(items, ramSectionRanges = [], delivery) {
        this.setSamplingPlan({ sidebarItems: items || [], ramSectionRanges, graphIntervalMs: 50 }, delivery);
    }

    setSamplingPlan(plan, delivery = this._delivery) {
        this._delivery = delivery;
        this._plan = plan || null;
        this._faultedStreamVars.clear();
        this._faultedVarMask = 0n;
        this._watchdog.resetRecoveryWindow();
        this._compileSamplingPlan();
        if (!this.stopped && this.transport?.isOpen && this.samplingEnabled) {
            void this._reconfigureSampling();
        }
    }

    _compileSamplingPlan() {
        const plan = this._plan;
        const frequencyHz =
            plan?.graphIntervalMs > 0 ? 1000 / Number(plan.graphIntervalMs) : this.options.frequencyHz || 30;
        const compiled = compileNearDapPlan({
            graphItems: plan?.graphItems || [],
            sidebarItems: plan?.sidebarItems || [],
            frequencyHz,
            memoryAp: this.memoryAp,
            unlimited: plan?.unlimited === true,
            unlimitedFrequencyHz: this.unlimitedFrequencyHz,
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
        const compiled = this._stream?.decodePlan || this._compiled;
        const periodMs = compiled
            ? compiled.graphNames.length
                ? compiled.periodMs
                : SIDEBAR_INTERVAL_MS
            : this.options.intervalMs || 100;
        const now = this._nowMs();
        const staleMs = Math.max(RATE_WINDOW_MS, (compiled?.periodMs || 0) * 2.5);
        const buckets = this._throughput._buckets;
        const stale = buckets.length <= this._throughput._head || now - buckets[buckets.length - 1].t > staleMs;
        const graphHz = this.samplingEnabled && !stale && compiled?.graphNames.length ? this._throughput.graphHz : 0;
        const sidebarHz =
            this.samplingEnabled && !stale && compiled?.sidebarNames.length
                ? Math.min(20, this._throughput.sidebarHz)
                : 0;
        const bytesPerSecond = this.samplingEnabled && !stale ? this._throughput.bytesPerSecond : 0;
        const graphTargetHz = unlimitedActive
            ? this._stream?.startRsp?.actualRateHz || compiled.sampleRateHz || DEFAULT_UNLIMITED_FREQUENCY_HZ
            : 1000 / (this._plan?.graphIntervalMs || 1000 / 30);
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
                      graphTargetHz,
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
            recoveringSampling: this._watchdog.recovering,
            nearDapMaxItems: this._maxStreamVars,
            nearDapOverflowCount: this._staticOverflowCount(compiled),
            nearDapLink: this.statusInfo
                ? {
                      mode: this.mode,
                      wireless: this.wireless,
                      wifi: this.wifi,
                      wifiHost: this.wifi ? this.wifiHost : "",
                      wifiPort: this.wifi ? this.wifiPort : 0,
                      boardMode: this.statusInfo.boardMode,
                      sleLinkSide: this.statusInfo.sleLinkSide,
                      wifiSaved: this.statusInfo.wifiSaved === true,
                      wifiIp: this.statusInfo.wifiIp || "",
                      wifiEndpoint: this.statusInfo.wifiEndpoint || "",
                      linkState: this.statusInfo.linkState,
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
                lastErrAck: this._lastTargetStats?.lastErrAck ?? 0,
                faultedVarMask: this._faultedVarMask.toString(16)
            },
            telemetryMetrics: this._buildTelemetryMetrics()
        };
    }

    async start(idleSerial = null) {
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
                          expectedLocalMac: this.options.expectedLocalMac,
                          clock: this.clock,
                          socketFactory: this.options.socketFactory,
                          onStreamData: (seq, payload, rxMs) => this._handleStreamData(seq, payload, rxMs),
                          onFatalError: (error) => this._handleSessionFailure(error)
                      }
                    : {
                          mode: this.mode,
                          port: this.port,
                          wireless: this.wireless,
                          profile:
                              this.wireless &&
                              (this.sleInterval === undefined || Number(this.sleInterval) === DEFAULT_SLE_INTERVAL)
                                  ? "stream"
                                  : "default",
                          peer: this.peer,
                          peerSave: this.peerSave,
                          unpair: this.options.unpair,
                          highBaudrate: this.highBaudrate,
                          sleInterval: this.sleInterval,
                          linkWaitMs: this.options.linkWaitMs,
                          expectedLocalMac: this.options.expectedLocalMac,
                          clock: this.clock,
                          portFactory: this.options.portFactory,
                          onStreamData: (seq, payload, rxMs) => this._handleStreamData(seq, payload, rxMs),
                          onFatalError: (error) => this._handleSessionFailure(error)
                      }
            );
            this.transport = transport;
            try {
                const status = await transport.open(idleSerial || null);
                this.statusInfo = status;
                if (
                    Number.isInteger(status?.maxStreamVars) &&
                    status.maxStreamVars >= 1 &&
                    status.maxStreamVars <= STREAM_MAX_VARS
                ) {
                    this._maxStreamVars = status.maxStreamVars;
                }
                this._inlineMemOpSupported = ((status?.features || 0) & FW_FEAT_STREAM_MEM_OP) !== 0;
                this._inlineMemBatchSupported = ((status?.features || 0) & FW_FEAT_STREAM_MEM_BATCH) !== 0;
                if (!status?.streamSupported && this.samplingEnabled) {
                    throw nearDapError(
                        "NEARDAP_UNSUPPORTED_FIRMWARE",
                        "Near-DAP firmware does not advertise autonomous streaming support (flag bit 7)",
                        { i18nKey: "neardap.firmwareUnsupported" }
                    );
                }
                this._activeClockHz = this.clockHz;
                this.swd = new CmsisDapSwd(transport, { errorFactory: nearDapSwdError });
                await this.swd.connect(this._activeClockHz, this.memoryAp);
                if (!this.options.skipIdentityCheck || this.targetCheck) {
                    await this._checkTargetIdentity();
                }
                this._compileSamplingPlan();
                if (this.samplingEnabled && this._compiled) {
                    await this._startSamplingLocked();
                }
                if (this.stopped) return false;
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
                this._stream.decodePlan = streamDecodePlan(this._compiled, this._stream.startRsp);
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

    async _startStreamLocked(plan = this._compiled, { resumeGap = null, fromWatchdogRecovery = false } = {}) {
        if (!plan || !plan.streamVars.length || !this.transport?.isOpen || this.stopped) return;
        if (!this.statusInfo?.streamSupported) {
            throw nearDapError(
                "NEARDAP_UNSUPPORTED_FIRMWARE",
                "Near-DAP firmware does not support onboard autonomous streaming",
                { i18nKey: "neardap.firmwareUnsupported" }
            );
        }
        const delivery = this._delivery;
        if (!resumeGap) this._resetThroughput();

        const keepaliveMs = resolveStreamKeepaliveMs(this);
        const enableSkipSwdErr = this.options.skipSwdErr !== false;
        const enableIsolateFault = this.options.isolateFault !== false;
        let flags = STREAM_FLAG_KEEP_CONNECTED;
        if (!this.swd?.connected) flags |= STREAM_FLAG_AUTO_ATTACH;
        if (plan.useDeltaTs) flags |= STREAM_FLAG_DELTA_TS;
        if (enableSkipSwdErr) flags |= STREAM_FLAG_SKIP_SWD_ERR;
        if (plan.autoMaxRate) flags |= STREAM_FLAG_AUTO_MAX_RATE;
        if (enableIsolateFault) flags |= STREAM_FLAG_ISOLATE_FAULT;
        const pending = [];
        this._startingBatches = pending;
        let startRsp;
        try {
            startRsp = await this.transport.streamStart(plan.streamVars, plan.sampleRateHz, {
                swdClockHz: this._activeClockHz,
                flags,
                maxBatchBytes: plan.maxBatchBytes,
                maxFlushMs: plan.maxFlushMs,
                apIndex: this.memoryAp,
                cswBase: this.swd?.cswBase || 0,
                keepaliveMs,
                resetCounters: !resumeGap
            });
        } finally {
            this._startingBatches = null;
        }
        if (this.connectionFailed) throw nearDapError("NEARDAP_IO", "Near-DAP disconnected during stream start");
        if (pending.length > MAX_START_BATCHES) {
            throw nearDapError("NEARDAP_PROTOCOL", "Too many Near-DAP stream batches before START completed");
        }

        const decodePlan = streamDecodePlan(plan, startRsp);
        this._faultedVarMask = 0n;
        this.swd?.invalidateCache();
        this._stream = {
            plan,
            decodePlan,
            delivery,
            sessionId: startRsp.sessionId,
            startRsp,
            keepaliveMs,
            receivedBatches: 0,
            sync: {
                probeBaseUs: null,
                hostBaseMs: null,
                lastDeliveredUs: this._sampleClock.lastDeliveredUs,
                lastFrameSeq: null,
                lastEndSampleIdx: null
            }
        };
        this._watchdog.start(this._stream, {
            keepaliveMs,
            fromRecovery: fromWatchdogRecovery,
            maxFlushMs: decodePlan.maxFlushMs,
            periodMs: decodePlan.periodMs
        });
        if (resumeGap && !this._discardPending) {
            const { startT, reason, delivery } = resumeGap;
            const endT = Math.max(startT ?? 0, this.clock.sampleNow?.() ?? this.clock.now());
            this.handlers.onSampleGap?.({ startT: startT ?? endT, endT, reason }, delivery);
        }
        for (const { seq, payload, rxMs } of pending) this._handleStreamData(seq, payload, rxMs);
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
            const noPendingFinalBatch =
                targetStats &&
                ((targetStats.samplesCaptured === 0 && targetStats.batchesSent === 0) ||
                    (targetStats.batchesSent > 0 && (active.receivedBatches || 0) >= targetStats.batchesSent));
            if (!discardPending && !finalReceived && !noPendingFinalBatch) {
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
        if (this.connectionFailed || this._discardPending) return;
        if (!stream) {
            const pending = this._startingBatches;
            if (pending && pending.length <= MAX_START_BATCHES) pending.push({ seq: _seq, payload, rxMs: _rxMs });
            return;
        }
        let batch;
        try {
            batch = parseStreamBatch(payload, stream.plan.varSizes);
        } catch {
            return;
        }
        if (batch.sessionId !== stream.sessionId) return;
        // Compare serial numbers modulo 2^32 before changing watchdog, fault or drain state.
        const previous = stream.sync.lastFrameSeq;
        if (previous !== null && ((batch.frameSeq - previous) | 0) <= 0) {
            if (
                batch.isFinal &&
                batch.frameSeq === previous &&
                !batch.samples?.length &&
                this._finalBatchWaiter?.sessionId === batch.sessionId
            ) {
                this._finalBatchWaiter.onFinal();
            }
            return;
        }
        stream.receivedBatches = (stream.receivedBatches || 0) + 1;
        this._watchdog.noteStreamData(stream, _rxMs);
        if (stream.stopDeliveryCutoffMs !== undefined && this._nowMs() > stream.stopDeliveryCutoffMs) {
            if (batch.isFinal && this._finalBatchWaiter?.sessionId === batch.sessionId) {
                this._finalBatchWaiter.onFinal();
            }
            return;
        }
        if (batch.faultedVarMask) this._applyFaultedVarMask(stream, batch);
        if (this._hostHold && !batch.isFinal && stream.sync.probeBaseUs !== null) {
            // Host consumption is backed up during autonomous unlimited streaming: skip enqueuing new
            // batches so Worker backlog stays bounded (~100 ms) instead of building multi-second lag.
            stream.sync.lastFrameSeq = batch.frameSeq;
            return;
        }

        const hostNowMs = this.clock.sampleNow?.() ?? this.clock.now();
        const decoded = decodeStreamBatchToFrames(
            batch,
            stream.decodePlan,
            stream.sync,
            hostNowMs,
            this._faultedVarMask
        );
        this._sampleClock.advanceToUs(stream.sync.lastDeliveredUs);

        if (batch.hadOverrun) {
            this._overruns++;
            this._missedDeadlines++;
        }
        if (batch.hadRingDrop) {
            this._ringDrops++;
        }
        if (batch.hadSwdError) {
            this._swdErrors++;
        }
        for (const gap of decoded.gaps) {
            if (gap.reason === "neardap_frame_loss") this._seqGaps++;
            if (gap.droppedFrames) this._missedDeadlines += gap.droppedFrames;
            this.handlers.onSampleGap?.(gap, stream.delivery);
        }
        if (batch.hadRingDrop && !decoded.gaps.length) {
            this.handlers.onSampleGap?.(
                { reason: "neardap_ring_drop", droppedFrames: 0, startT: hostNowMs, endT: hostNowMs, t: hostNowMs },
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
        this._throughput.reset();
    }

    _updateThroughput(frameBytes, frames, graphFrames, sidebarFrames) {
        this._throughput.record(frameBytes, frames, graphFrames, sidebarFrames);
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
            const minInterval = hybrid ? HOST_POLL_HYBRID_INTERVAL_MS : SIDEBAR_INTERVAL_MS;
            const handledInline =
                hybrid &&
                (await executeInlineHybridPoll(this, {
                    due,
                    plan,
                    delivery,
                    current,
                    cycleBudgetMs,
                    hostPollBytes: HOST_POLL_BYTES,
                    minInterval
                }));
            if (!handledInline) {
                await this._withSwdBus(
                    async () => {
                        const samples = [];
                        const epoch = this.targetEpoch;
                        const readStart = this._nowMs();
                        const guard = () => {
                            if (!current())
                                throw Object.assign(new Error("Sampling plan changed"), {
                                    code: "LIVE_READ_CANCELLED"
                                });
                            this._assertReadCurrent(epoch, readStart + cycleBudgetMs);
                        };
                        const budget = this._runtimeReadBudget(cycleBudgetMs);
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
                                    diagnostic: runtimeDiagnostic(error)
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
        }
        if (current()) {
            const next = watches.reduce((time, watch) => Math.min(time, watch.graphAt, watch.sidebarAt), Infinity);
            const floor = plan.streamVars.length ? HOST_POLL_HYBRID_INTERVAL_MS : 10;
            this._scheduleHostPoll(Math.max(floor, next - this._nowMs()));
        }
    }

    _nextSampleTimeMs() {
        return this._sampleClock.nextMs();
    }

    async _sleep(ms) {
        if (!(ms > 0)) return;
        await new Promise((resolve) => this.clock.schedule(resolve, ms));
    }

    async _runWatchdogKeepalive(stream) {
        return this._enqueue(async () => {
            if (this._stream !== stream || this.stopped || this.connectionFailed || !this.transport?.isOpen) {
                return "ok";
            }
            if (!this.wireless) {
                const stats = await this.transport.streamTargetStats();
                if (!stats) return "error";
                this._lastTargetStats = stats;
                if (!stats.running || (stream.sessionId && stats.sessionId && stats.sessionId !== stream.sessionId)) {
                    return "target_stopped";
                }
                return "ok";
            }
            const status = await this.transport.queryStatus();
            if (!status) return "error";
            this.statusInfo = status;
            if (!status.linkReady || status.linkState !== "READY") return "link_down";
            return "ok";
        });
    }

    async _runWatchdogRecovery(stream, reason, exhausted) {
        await this._enqueue(async () => {
            if (
                this._stream !== stream ||
                this.stopped ||
                this.connectionFailed ||
                !this.samplingEnabled ||
                !this.transport?.isOpen
            ) {
                return;
            }
            if (exhausted) {
                this._handleSessionFailure(
                    nearDapError(
                        "NEARDAP_STREAM_STALLED",
                        `Near-DAP sampling stream stalled (${reason}) and exceeded recovery limit`,
                        { i18nKey: "err.NEARDAP_STREAM_STALLED", reason }
                    )
                );
                return;
            }
            this._watchdog.recordRecoveryAttempt();
            const gapStartT = this._sampleClock.lastMsOrNow();
            if (
                this.wireless &&
                (reason === "link_down" || !this.statusInfo?.linkReady || this.statusInfo?.linkState !== "READY")
            ) {
                const linkDeadline = this._nowMs() + LINK_WAIT_TIMEOUT_MS;
                let ready = false;
                while (
                    this._nowMs() < linkDeadline &&
                    !this.stopped &&
                    !this.connectionFailed &&
                    this.transport?.isOpen
                ) {
                    const status = await this.transport.queryStatus().catch(() => null);
                    if (status) {
                        this.statusInfo = status;
                        if (status.linkReady && status.linkState === "READY") {
                            ready = true;
                            break;
                        }
                    }
                    await this._sleep(LINK_POLL_INTERVAL_MS);
                }
                if (!ready) {
                    if (this.stopped || this.connectionFailed) return;
                    this._handleSessionFailure(
                        nearDapError(
                            "NEARDAP_SLE_LINK",
                            "Near-DAP SLE link did not recover during stream stall recovery",
                            { i18nKey: "err.NEARDAP_SLE_LINK", reason }
                        )
                    );
                    return;
                }
            }
            if (this.stopped || this.connectionFailed || !this.samplingEnabled || !this.transport?.isOpen) return;
            await this._stopStreamLocked({ discardPending: true, drainTimeoutMs: 60 }).catch(() => {});
            await this.swd.connect(this._activeClockHz, this.memoryAp);
            if (this.stopped || this.connectionFailed || !this.samplingEnabled || !this._compiled?.streamVars?.length) {
                return;
            }
            await this._startStreamLocked(this._compiled, {
                fromWatchdogRecovery: true,
                resumeGap: { startT: gapStartT, reason: "neardap_stream_recovered", delivery: stream.delivery }
            });
        });
    }

    _applyFaultedVarMask(stream, stats) {
        const nextMask = this._faultedVarMask | stats.faultedVarMask;
        const newlyFaulted = nextMask & ~this._faultedVarMask;
        this._faultedVarMask = nextMask;
        if (newlyFaulted === 0n) return;
        const badReads = [];
        for (const read of stream.plan.reads) {
            for (let idx = read.first; idx < read.end; idx++) {
                if ((newlyFaulted & (1n << BigInt(idx))) !== 0n) {
                    badReads.push(read);
                    this._faultedStreamVars.add(read.name);
                    break;
                }
            }
        }
        if (!badReads.length) return;
        const summary = badReads
            .map((read) => `${read.name} @ 0x${(read.address >>> 0).toString(16).toUpperCase()}`)
            .join(", ");
        const ackSuffix = stats.lastErrAck ? ` (ACK=${stats.lastErrAck})` : "";
        const hasHealthy = stream.plan.reads.some((read) => !this._faultedStreamVars.has(read.name));
        this.handlers.onError?.(
            nearDapError(
                "NEARDAP_SWD_FAULT",
                hasHealthy
                    ? `Near-DAP SWD fault reading ${summary}${ackSuffix}; isolated by firmware so other variables keep streaming`
                    : `Near-DAP SWD fault reading ${summary}${ackSuffix}`,
                {
                    lastErrVarIdx: stats.lastErrVarIdx ?? null,
                    lastErrAck: stats.lastErrAck ?? 0,
                    faultedVarMask: nextMask.toString(16)
                }
            )
        );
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
            gapStartT = this._sampleClock.lastMsOrNow();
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
                await this._startStreamLocked(streamPlan, {
                    resumeGap: { startT: gapStartT, reason: "neardap_swd_bus_pause", delivery: streamDelivery }
                });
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
        const budgetMs = Math.min(Math.max(Number(timeoutMs) || 5000, 1), 5000);
        const isWrite = writes.length > 0;
        if (isWrite) this._pendingWrites++;
        try {
            return await this._enqueue(async () => {
                const deadline = this._nowMs() + budgetMs;
                return executePeripheralTransaction(this, { reads, writes, epoch, deadline });
            });
        } finally {
            if (isWrite) this._pendingWrites = Math.max(0, this._pendingWrites - 1);
        }
    }

    _swdCoreMemory(epoch, timeoutMs) {
        return createSwdCoreMemory(this, epoch, timeoutMs);
    }

    async readChipInfo() {
        const epoch = this.targetEpoch;
        return this._enqueue(() =>
            this._withSwdBus(async () => {
                const info = await readChipInfo(this._swdCoreMemory(epoch, 2500), {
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
            this._withSwdBus(() => readFaultInfo(this._swdCoreMemory(epoch, 2500), this.canWrite))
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

    async _closeTransport(options = {}) {
        const transport = this.transport;
        this.transport = null;
        this.swd = null;
        this._runtimePlans.clear();
        if (transport) {
            try {
                await transport.close(options);
            } catch {
                this._closeFailed = true;
            }
            this.lastExitAck = transport.lastExitAck ?? null;
            this.lastExitStatus = transport.lastExitStatus ?? null;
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

    async stop({ discardPending = false, park = null } = {}) {
        this.stopped = true;
        this._discardPending ||= discardPending;
        this.samplingEnabled = false;
        this._cancelHostPoll();
        this._cancelKeepalive();
        return this._enqueue(async () => {
            let streamStopFailed = false;
            let disconnectFailed = false;
            this.lastStopError = null;
            try {
                if (this._stream) {
                    try {
                        const stats = await this._stopStreamLocked({ discardPending });
                        if (stats && (stats.running || stats.status !== STREAM_STATUS_OK)) {
                            streamStopFailed = true;
                        }
                    } catch (error) {
                        streamStopFailed = true;
                        this.lastStopError = error;
                    }
                }
                if (this.swd?.connected && !streamStopFailed) {
                    try {
                        await this.swd.disconnect();
                    } catch (error) {
                        disconnectFailed = true;
                        if (!this.lastStopError) this.lastStopError = error;
                    }
                }
            } finally {
                const canPark = Boolean(park) && !streamStopFailed && !disconnectFailed && !this.connectionFailed;
                await this._closeTransport({
                    skipStreamStop: streamStopFailed,
                    ...(canPark ? { park } : {})
                });
            }
            this.lastCloseInfo = {
                streamStopFailed,
                disconnectFailed,
                exitAck: this.lastExitAck ?? null,
                exitStatus: this.lastExitStatus ?? null
            };
            return !this._closeFailed;
        });
    }
}

module.exports = { NearDapSamplingSession, NEAR_DAP_SAMPLING_LIMITS, NEAR_DAP_CAPABILITIES };
