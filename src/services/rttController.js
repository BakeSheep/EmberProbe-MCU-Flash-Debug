"use strict";
const { frontendConfiguration } = require("./frontendSettings");

// RTT orchestration on the extension host: picks the OpenOCD session to attach to (the managed debug server first,
// then the live-watch session, otherwise a lightweight session under this controller's own "rtt" lease), resolves the
// control block, drives the session-layer rttControl transactions with a backoff retry while the firmware initializes,
// reads each up channel from its RTT TCP port into a bounded buffer, and follows probe-session switches: operations
// that take over the probe ask the controller to yield until the next session. OpenOCD uses its channel TCP ports,
// while exact-address XR-DAP streams use bounded transactions on the existing sampling worker.
//
// Every state change runs through one queue, so a start, stop, yield or session change that arrives while another is
// in flight acts on its final state. Queued tasks call the internal methods directly and must never await _enqueue.

const net = require("net");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { rttStartSettings, resolveControlBlock } = require("../rttControlBlock");
const { RttBuffer } = require("../rttBuffer");
const { RttDefmtDecoder } = require("../rttDefmtDecoder");
const { MAX_SERVER_COMMANDS, MAX_WRITE_BYTES } = require("../rttControl");
const { findFreePort } = require("../liveWatch");
const { writableRamSectionRanges } = require("./liveWatchService");
const { CACHE_KEYS } = require("../cacheKeys");
const { serializeError } = require("./errorEnvelope");
const { backendConnectionIdentity } = require("../backends/contract");
const { createDefaultBackendRouter } = require("../backends");
const { sessionPolicyFor } = require("./samplingSessionLauncher");

// The firmware may need several rounds after reset before the control block and its channels appear.
const START_FIRST_DELAY_MS = 200;
const START_BACKOFF_FACTOR = 1.5;
const START_MAX_DELAY_MS = 2000;
const START_MAX_ATTEMPTS = 12;
// An automatic start, or any start on a debug server, may meet a target halted before the firmware initialized RTT:
// a debug launch stops at its entry point after the startup code cleared the control block. An exact block is cheap
// to ask for, so it waits about five minutes for the user to resume; a scan keeps the short ladder.
const HALTED_START_MAX_ATTEMPTS = 150;
// Sessions are replaced with short gaps (an operation stops the old one before it reserves the probe; live watch
// restores 350 ms after a debug server stops). A pending controller decides only after the probe stayed quiet this long.
const PENDING_SETTLE_MS = 1000;
// The ELF service reports these while it reloads; the symbol outranks every scan, so RTT waits for it.
const TRANSIENT_ELF_ERRORS = ["ELF_LOADING", "ELF_CHANGED"];
// A shared host can be busy for one transaction; the retry ladder outlasts that.
const TRANSIENT_HOST_ERRORS = ["LIVE_READ_CANCELLED", "PROBE_CONNECTION_BUSY_TIMEOUT"];
const METRICS_INTERVAL_MS = 1000;
const MODE_CONNECT_TIMEOUT_MS = 10000;
// A shared host can hold its lock past a mode write's budget. Nothing reached the target then, so the write repeats
// until the mode deadline above.
const MODE_BUSY_RETRY_MS = 100;
// OpenOCD unregisters its RTT poll after one failed read, such as a poll that meets a target reset, and leaves the data
// ports open, so the stream stops with nothing to see on the host. Target data whose read offset and host byte count
// both stay put over this many consecutive telemetry samples, and at least this long, means nobody is reading it.
const STALL_SAMPLES = 3;
const STALL_MIN_MS = 3000;
const STALL_POLLING_FACTOR = 4; // A slow polling interval needs a longer quiet period before it counts.

const rttError = (code, message, details) =>
    Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
const probeBusy = (message) => Object.assign(new Error(message), { code: "PROBE_BUSY", retryable: true });

// Preserve structured diagnostics for the UI while stripping live-sampling-only i18n keys.
function formatRttError(error) {
    const formatted = serializeError(error);
    if (formatted.i18nKey === "live.probeDisconnected") {
        delete formatted.i18nKey;
        delete formatted.i18nParams;
    }
    return formatted;
}

class RttController {
    // host: the provider. options: { vscode, ManagedOpenOcdSession, clock, net, findFreePort, rttSettings, autoStart,
    // ramRegions, onStatus, onBeforeStop, onData, onAutoStart } — the functions are injectable so tests can drive them.
    constructor(host, options = {}) {
        this.host = host;
        this._vscode = options.vscode;
        this._ManagedOpenOcdSession = options.ManagedOpenOcdSession;
        this.clock = { ...SYSTEM_CLOCK, ...options.clock };
        if (options.clock?.now && !options.clock.monotonicMs) this.clock.monotonicMs = options.clock.now;
        this.net = options.net || net;
        this._findFreePort = options.findFreePort || findFreePort;
        this._rttSettings = options.rttSettings;
        this._ramRegions = options.ramRegions;
        this._resolveDefmtHelper = options.resolveDefmtHelper || null;
        this._createDefmtDecoder = options.createDefmtDecoder || ((opts) => new RttDefmtDecoder(opts));
        this.onStatus = options.onStatus || (() => {});
        this.onBeforeStop = options.onBeforeStop || (() => {});
        this.onData = options.onData || (() => {});
        this._autoStart = options.autoStart;
        this.onAutoStart = options.onAutoStart || (() => this.start({ origin: "auto" }).catch(() => {}));
        this.state = "stopped"; // stopped | starting | running | pending-host
        this.source = null; // debug-server | live-watch | own-session
        this.reason = null;
        this.channels = null;
        this.missingChannels = []; // Selected up channels the firmware did not configure.
        // The up channels the firmware listed last, kept after stop so the channel picker can offer them.
        this.firmwareChannels = [];
        this.error = null;
        this._hostSession = null;
        this._ownSession = null;
        this._lease = null;
        this._buffers = new Map(); // up channel index -> RttBuffer
        this._decodedBuffers = new Map(); // defmt up channel index -> RttBuffer (UTF-8 decoded lines)
        this._defmtDecoders = new Map(); // defmt up channel index -> RttDefmtDecoder
        this._bufferGeneration = 0;
        this._injectedTransport = options.transport || null;
        this._transport = options.transport || null;
        this._recoveredChannels = new Set(); // Channels re-attached for a lost data port that have not connected since.
        this._stallWatch = new Map(); // up channel index -> { readOffset, received, since, samples } while data waits
        this._stallRecovered = false; // Restarted for a stalled stream and no byte has arrived since.
        this.recovery = null; // The last automatic re-attachment of this run: { reason, channel, at }.
        this._servers = []; // [{ port, channel }]
        this._block = null;
        this._attachRun = 0;
        this._retryTimer = null;
        this._retry = null; // { attempts, delayMs, reason } while starting
        this._startAttempts = 0;
        this._settleTimer = null;
        // Yielding keeps the user's intent: a controller that owned its session restores it once no borrowed session
        // remains, however many operations it yielded to in between.
        this._ownSessionIntent = false;
        this.switchingSamplingHost = false;
        this._yieldOperation = null;
        this._queue = Promise.resolve();
        this._queued = 0;
        this._interrupts = 0; // Bumped ahead of the queue so a long control-block scan stops between slices.
        this._runSettings = null;
        this._origin = null;
        this._autoHost = null; // The host automatic start already acted on, or the user stopped RTT on.
        this._modeIdentity = null;
        this._metricsTimer = null;
        this._nativeInputPending = false;
        this._modeConnectTimer = null;
        this._metricsBusy = false;
        this._rates = new Map();
        this._fallbackRouter = null;
        this._dataListeners = new Set();
        this._statusListeners = new Set();
        this.targetTelemetry = { available: false, reason: "RTT_NOT_RUNNING", sampledAt: null, channels: [] };
    }

    subscribeData(listener) {
        this._dataListeners.add(listener);
        return () => this._dataListeners.delete(listener);
    }

    subscribeStatus(listener) {
        this._statusListeners.add(listener);
        return () => this._statusListeners.delete(listener);
    }

    _router() {
        return (
            this.host._backendRouter ||
            (this._fallbackRouter ??= createDefaultBackendRouter(this.host, {
                vscode: this._vscode,
                ManagedOpenOcdSession: this._ManagedOpenOcdSession
            }))
        );
    }

    _sessionBackendId(session) {
        return (
            session?.options?.backendId ||
            session?.backendId ||
            session?.options?.backend ||
            session?.options?.samplingBackend ||
            this._router().activeBackend().id
        );
    }

    _sessionBackend(session) {
        if (!session) return null;
        return this._router().getBackend?.(this._sessionBackendId(session)) || null;
    }

    _sessionRttFacet(session) {
        return this._sessionBackend(session)?.facets?.rtt || null;
    }

    _usesTargetEpochControl() {
        return (
            this._transport?.usesTargetEpochControl === true ||
            this._sessionRttFacet(this._hostSession)?.usesTargetEpochControl === true
        );
    }

    _usesHostSend() {
        return this._usesTargetEpochControl() || this._transport?.usesHostSend === true;
    }

    _resolveTransport(session) {
        if (this._injectedTransport) return this._injectedTransport;
        const operation = this._router().requireOperation("rtt", { session });
        return operation.facet.createTransport({
            clock: this.clock,
            net: this.net,
            findFreePort: this._findFreePort,
            host: this.host,
            session,
            control: (op, options) => this._nativeControl(op, options),
            enqueue: (poll) => this._enqueue(poll)
        });
    }

    // True when RTT is actively running/starting or waiting to share a live-watch/debug host, so incompatible
    // sampling overlays (which do not support RTT) yield to the primary backend.
    requiresSharedSampling() {
        return (
            this.switchingSamplingHost ||
            this.state === "running" ||
            this.state === "starting" ||
            (this.state === "pending-host" && (!this._ownSessionIntent || this._yieldOperation === "liveWatch"))
        );
    }

    status() {
        const targetEpoch = this._hostSession?.targetEpoch;
        if (
            this.targetTelemetry.available &&
            targetEpoch !== undefined &&
            this.targetTelemetry.targetEpoch !== targetEpoch
        )
            this.targetTelemetry = { available: false, reason: "LIVE_READ_CANCELLED", sampledAt: null, channels: [] };
        const servers = this._transport?.servers
            ? this._transport.servers()
            : this._servers.map((server) => ({ ...server }));
        return {
            state: this.state,
            source: this.source,
            reason: this.reason,
            yieldedFor: this._yieldOperation,
            retry: this._retry,
            block: this._block
                ? {
                      source: this._block.source,
                      address: this._block.address,
                      size: this._block.size,
                      exact: this._block.exact === true
                  }
                : null,
            channels: this._publicChannels(),
            missingChannels: this.missingChannels,
            firmwareChannels: this.firmwareChannels,
            configuredPollingIntervalMs: this._runSettings?.configuredPollingIntervalMs ?? null,
            pollingIntervalMs: this._runSettings?.pollingIntervalMs ?? null,
            targetDroppedBytes: null,
            targetTelemetry: this.targetTelemetry,
            ...(this._usesTargetEpochControl() ? { targetEpoch } : {}),
            recovery: this.recovery,
            servers,
            buffers: [...this._buffers.entries()].map(([channel, buffer]) => ({
                channel,
                connected: this._transport?.isChannelConnected ? this._transport.isChannelConnected(channel) : false,
                ...buffer.stats(),
                receivedBytes: buffer.end,
                rateBytesPerSecond: this._rates.get(channel)?.rate ?? null
            })),
            error: this.error
        };
    }

    // Cursor read of one up channel for terminal and Agent consumers; see RttBuffer.read for the request shape.
    read(channel, request = {}) {
        if (this.state !== "running")
            throw rttError("RTT_NOT_RUNNING", `RTT is ${this.state || "stopped"}`, { state: this.state });
        const buffer = this._buffers.get(channel);
        if (!buffer) throw rttError("RTT_UNKNOWN_CHANNEL", `RTT channel ${channel} is not available`, { channel });
        return buffer.read(request);
    }

    // Cursor read of decoded UTF-8 lines for defmt channels; non-defmt channels fall back to raw read().
    readDecoded(channel, request = {}) {
        if (this.state !== "running")
            throw rttError("RTT_NOT_RUNNING", `RTT is ${this.state || "stopped"}`, { state: this.state });
        const buffer = this._decodedBuffers.get(channel) || this._buffers.get(channel);
        if (!buffer) throw rttError("RTT_UNKNOWN_CHANNEL", `RTT channel ${channel} is not available`, { channel });
        return buffer.read(request);
    }

    channelFormat(channel) {
        return this.channels?.up?.find((entry) => entry.index === channel)?.format ?? "text";
    }

    // Writes to a down channel through the active RTT transport. Returns the bytes accepted.
    write(channel, data, expectedTargetEpoch) {
        if (this.state !== "running")
            throw rttError("RTT_NOT_RUNNING", `RTT is ${this.state || "stopped"}`, { state: this.state });
        const down = this.channels?.up?.find((entry) => entry.index === channel)?.downChannel ?? channel;
        const hasDownBuffer = !!this.channels?.down?.some((entry) => entry.index === down && entry.size > 0);
        if (this._usesHostSend()) {
            if (!this._transport.allReceiversReady())
                throw rttError("RTT_CHANNEL_DISCONNECTED", `RTT channel ${down} has no data connection`, { channel });
            if (!hasDownBuffer)
                throw rttError("RTT_INPUT_UNAVAILABLE", `RTT channel ${down} has no down buffer`, { channel });
            const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8");
            if (bytes.length > MAX_WRITE_BYTES)
                throw rttError("RTT_WRITE_TOO_LARGE", `RTT input is limited to ${MAX_WRITE_BYTES} bytes per line`, {
                    channel,
                    bytes: bytes.length,
                    maxBytes: MAX_WRITE_BYTES
                });
            return bytes.length ? this._sendNative(down, bytes, expectedTargetEpoch) : 0;
        }
        if (!this._transport?.write)
            throw rttError("RTT_CHANNEL_DISCONNECTED", `RTT channel ${down} has no data connection`, { channel });
        return this._transport.write(down, data, {
            displayChannel: channel,
            hasDownBuffer,
            session: this._hostSession
        });
    }

    _sendNative(channel, bytes, expectedTargetEpoch) {
        const epochControl = this._usesTargetEpochControl();
        if (this._queued >= MAX_SERVER_COMMANDS || (epochControl && this._nativeInputPending))
            throw rttError("RTT_INPUT_BUSY", "RTT input queue is full", { channel });
        const run = this._attachRun;
        const interrupts = this._interrupts;
        const generation = this.host._samplingConfiguration?.currentGeneration?.();
        const session = this._session();
        const epoch = expectedTargetEpoch ?? session.targetEpoch;
        if (epochControl) this._nativeInputPending = true;
        const pending = this._enqueue(async () => {
            if (generation !== undefined) this.host._samplingConfiguration.assertGeneration(generation, "rtt");
            if (
                run !== this._attachRun ||
                interrupts !== this._interrupts ||
                session !== this._hostSession ||
                !this._transport?.allReceiversReady?.()
            )
                throw rttError("RTT_CANCELLED", "The RTT attachment changed before sending input");
            if (epochControl) {
                const result = await this._nativeControl("input", { channel, data: bytes }, epoch);
                return result.bytesWritten;
            }
            const router = this._router();
            if (typeof router?.assertSessionCurrent === "function") {
                router.assertSessionCurrent(session, {
                    probeConnectionService: this.host._probeConnectionService,
                    purpose: "rtt"
                });
            } else {
                this.host._probeConnectionService?.assertCurrent?.(session);
            }
            const result = await session.rttControl({ operation: "send", channel, bytes: Array.from(bytes) });
            if (!Number.isSafeInteger(result?.written) || result.written < 1 || result.written > bytes.length)
                throw Object.assign(rttError("RTT_INPUT_RESULT_UNKNOWN", "Could not confirm RTT input"), {
                    details: { resultUnknown: true }
                });
            return result.written;
        });
        return epochControl ? pending.finally(() => (this._nativeInputPending = false)) : pending;
    }

    currentNativeSession() {
        return this._sessionRttFacet(this._hostSession)?.usesNativeChipSession === true ? this._hostSession : null;
    }
    nativeInputIdentity() {
        const options = this._hostSession?.options;
        if (!options) return null;
        return this._sessionRttFacet(this._hostSession)?.nativeInputIdentity?.(options) || null;
    }
    inputConnectionIdentity() {
        const options = this._hostSession?.options;
        if (!options) return null;
        const backendId = this._sessionBackendId(this._hostSession);
        const backend = this._router().getBackend?.(backendId);
        if (typeof backend?.facets?.rtt?.inputIdentity === "function") {
            const customIdentity = backend.facets.rtt.inputIdentity(options);
            if (customIdentity) return customIdentity;
        }
        const native = this.nativeInputIdentity();
        if (native) return { ...native, anonymous: false };
        if (backend) {
            const identity = backendConnectionIdentity(backend, options, { required: false });
            if (!identity) return { backend: backendId, anonymous: true };
            const attachmentId = identity.attachmentId || options.selectionIdentity?.attachmentId || "";
            const targetIdentity =
                options.targetIdentity ||
                (options.targetCheck?.checkId
                    ? require("../chip/targetIdentity").observedTargetIdentity(options.targetCheck.checkId)
                    : null);
            return {
                backend: identity.backendId,
                ...(identity.transportKind ? { transportKind: identity.transportKind } : {}),
                ...(identity.probe ? { probe: identity.probe } : {}),
                ...(identity.probeSerial ? { probeSerial: identity.probeSerial } : {}),
                ...(identity.endpoint ? { endpoint: identity.endpoint } : {}),
                ...(identity.deviceId ? { deviceId: identity.deviceId } : {}),
                ...(attachmentId ? { attachmentId } : {}),
                ...(targetIdentity ? { targetIdentity } : {}),
                ...(identity.target ? { target: identity.target } : {}),
                anonymous: identity.anonymous === true
            };
        }
        return { backend: backendId, anonymous: true };
    }

    // Manual start. Resolves once the attachment is launched; the retry ladder finishes in the background and
    // The text encoding of an up channel, without touching status or telemetry.
    channelEncoding(channel) {
        return this.channels?.up?.find((entry) => entry.index === channel)?.encoding ?? "utf-8";
    }

    // reports through onStatus. Terminal setup failures reject. A pending controller stops waiting: the user asked now.
    // origin: "user" may write configured channel modes; "agent" and "auto" never acquire that intent, and "auto" only
    // borrows a session that already holds the probe.
    start({ origin = "user" } = {}) {
        return this._enqueue(async () => {
            if (this.state === "running" || this.state === "starting") return this.status();
            if (this.state === "stop-failed") throw this._exitUnconfirmed();
            if (origin === "auto" && (this.state !== "stopped" || !this._selectHost()?.session)) return this.status();
            const interrupts = this._interrupts;
            const settings = rttStartSettings(this._settings(), origin);
            let selection = this._selectHost(settings);
            const router = this._router();
            router.assertAvailable("rtt", { session: selection?.session });
            if (!this.host._backendRouter) this.host._samplingConfiguration?.assertAvailable?.("rtt");
            if (
                !selection &&
                this.host._sampling?.running &&
                this._sessionRttFacet(this.host._sampling.session)?.requiresWritableAndExactBlock === true &&
                typeof this.host._sampling.shareWithRtt === "function"
            ) {
                await this.host._sampling.shareWithRtt();
                selection = this._selectHost(settings);
                if (interrupts !== this._interrupts) return this.status();
            }
            if (selection?.error) throw selection.error;
            if (selection?.blocked === "sampling-incompatible") {
                const sampling = this.host._sampling;
                const currentId = this._sessionBackendId(sampling.session);
                const rttRoute = router.resolveFacet("rtt");
                const isOverlay = router.getBackend(currentId)?.activationMode === "auto-overlay";
                if (
                    rttRoute.backend?.id === currentId &&
                    typeof rttRoute.facet?.createOwnSession === "function" &&
                    (isOverlay || rttRoute.facet?.stopsIncompatibleSampling === true)
                ) {
                    await sampling.stop();
                    selection = null;
                    if (interrupts !== this._interrupts) return this.status();
                } else {
                    if (!isOverlay)
                        throw rttError("BACKEND_UNSUPPORTED", "The active sampling session cannot share RTT");
                    router.assertAvailable("rtt", { allowOverlay: false });
                    router.assertAvailable("sampling", {
                        allowOverlay: false,
                        host: this.host,
                        activeItems: sampling.activeReadPlan()
                    });
                    this.switchingSamplingHost = true;
                    try {
                        await sampling.refreshSamplingPlan();
                    } finally {
                        this.switchingSamplingHost = false;
                    }
                    selection = this._selectHost(settings);
                    if (interrupts !== this._interrupts) {
                        this._autoHost = selection?.session;
                        return this.status();
                    }
                    if (!selection?.session)
                        throw rttError("BACKEND_UNSUPPORTED", "No compatible sampling session is available for RTT");
                }
            }
            if (selection?.blocked === "multicore")
                throw rttError("RTT_MULTICORE_UNSUPPORTED", "RTT control is unavailable for multicore debug sessions");
            if (selection?.blocked) throw probeBusy("The debug server is starting; start RTT once it is ready");
            // A start that cannot get a session leaves a pending controller as it was: its intent to restore the
            // owned session and its settle timer survive, so the wait still ends in a resume.
            const waiting = {
                _runSettings: this._runSettings,
                _origin: this._origin,
                _modeIdentity: this._modeIdentity,
                _ownSessionIntent: this._ownSessionIntent,
                _yieldOperation: this._yieldOperation
            };
            this._runSettings = settings;
            this._origin = origin;
            this._modeIdentity = null;
            this._cancelTimers();
            this._ownSessionIntent = false;
            this._yieldOperation = null;
            this._recoveredChannels.clear();
            this._stallRecovered = false;
            this.recovery = null;
            this.error = null;
            if (!selection) {
                try {
                    await this._startOwnSession();
                } catch (error) {
                    if (this.state !== "stop-failed") Object.assign(this, waiting);
                    if (this.state === "pending-host") this._armSettle();
                    throw error;
                }
            } else {
                this._hostSession = selection.session;
                this.source = selection.source;
            }
            const failure = await this._attach(interrupts);
            if (failure) throw failure;
            return this.status();
        });
    }

    stop() {
        this._interrupts++;
        this._autoHost = this._hostSession ?? this._debugTransitionSession ?? this._autoHost;
        return this._enqueue(async () => {
            const failure = await this._stopInternal("user-stopped");
            if (failure) throw failure;
        });
    }

    // True when yielding would actually release something: the owned session and lease, an active attachment, or a
    // queued change that may produce one.
    holdsProbe() {
        return !!this._ownSession || this.state === "running" || this.state === "starting" || this._queued > 0;
    }

    requiresSharedOpenOcdSampling() {
        return (
            (this.holdsProbe() || this.state === "pending-host" || this._autoStartEnabled()) &&
            !this._hasExactBlock(this._runSettings || this._settings())
        );
    }

    // A probe operation that will take the connection over (debug start, live watch, flash) asks RTT to release
    // everything first. The user's intent is kept: the controller re-attaches when the next session appears.
    // Returns null when nothing is held, so callers stay synchronous in the common case.
    yieldForRestart(operation) {
        // A manual RTT start is waiting on this very sampling restart in the RTT queue.
        if (operation === "liveWatch" && this.switchingSamplingHost && !this._ownSession && !this._hostSession)
            return null;
        if (!this.holdsProbe()) return null;
        return this._yield(operation, false);
    }

    // An operation that shares a borrowed host but needs the probe to itself (chip info, an Agent read) only displaces
    // a session RTT owns; it never detaches RTT from a live-watch or debug session.
    yieldOwnSession(operation) {
        if (!this._ownSession && !(this._queued > 0 && !this._hostSession)) return null;
        return this._yield(operation, true);
    }

    _yield(operation, ownOnly) {
        this._interrupts++;
        return this._enqueue(async () => {
            if (this.state === "stopped" || (ownOnly && !this._ownSession)) return false;
            if (this.state === "stop-failed") throw this._exitUnconfirmed();
            this._ownSessionIntent ||= !!this._ownSession;
            this._yieldOperation = operation || null;
            const failure = await this._detachToPending("yielded");
            if (failure) throw failure;
            return true;
        });
    }

    suspendForDebugTransition(session) {
        if (this._debugTransitionSession === session) return;
        this._debugTransitionSession = session;
        if (this._hostSession === session) {
            // Stop polling before the debug request resets the target or changes its memory.
            this._transport?.cancelTimers?.();
            void this.yieldForRestart("debug")?.catch(() => {});
        }
    }

    resumeAfterDebugTransition(session) {
        if (this._debugTransitionSession !== session) return;
        this._debugTransitionSession = null;
        this.onSessionsChanged();
    }

    // Session topology changed (debug server started or stopped, live watch started or stopped, flash finished).
    onSessionsChanged() {
        if (this._debugTransitionSession && this._debugTransitionSession !== this.host.debugLaunch?.managedServer)
            this._debugTransitionSession = null;
        if (this.state === "stopped" && !this._queued) {
            this._maybeAutoStart();
            return;
        }
        void this._enqueue(() => this._reconcile());
    }

    // One attempt per host session, and none after the user stopped RTT on it. Starting a session never hands it a
    // second try: a failure is reported once and a manual start is the way back.
    _maybeAutoStart() {
        if (!this._autoStartEnabled()) return;
        const selection = this._selectHost();
        if (!selection) this._autoHost = null;
        if (!selection?.session || selection.session === this._autoHost) return;
        this._autoHost = selection.session;
        this.onAutoStart();
    }

    _autoStartEnabled() {
        if (this._autoStart) return this._autoStart() === true;
        return frontendConfiguration(this._vscode)?.get("rtt.autoStart", false) === true;
    }

    // A probe lease changed: this is what ends a pending wait for an operation that hosts no session.
    onProbeChanged() {
        if (this.state === "pending-host") this.onSessionsChanged();
    }

    _enqueue(task) {
        this._queued++;
        const result = this._queue.then(task).finally(() => {
            this._queued--;
        });
        this._queue = result.catch(() => {});
        return result;
    }

    async _reconcile() {
        if (this.state === "stop-failed") return;
        if (this.state === "stopped") {
            this._maybeAutoStart();
            return;
        }
        const selection = this._selectHost();
        if (selection?.session) {
            if (this.state === "pending-host") {
                this._cancelSettle();
                this._hostSession = selection.session;
                this.source = selection.source;
                await this._attach();
            } else if (selection.session !== this._hostSession) {
                if (await this._detachToPending("host-switched")) return;
                this._cancelSettle();
                this._hostSession = selection.session;
                this.source = selection.source;
                await this._attach();
            }
            return;
        }
        if (this.state === "pending-host") this._armSettle();
        else if (!this._ownSession) await this._detachToPending("host-ended");
    }

    // The probe stayed quiet: restore the owned session, or stop when nothing is left to follow. A busy probe keeps the
    // wait going; its lease release reconciles again.
    async _settle() {
        if (this.state !== "pending-host" || this._selectHost() || this._probeBusy()) return;
        if (this._ownSessionIntent) await this._resumeOwnSession();
        else await this._stopInternal("host-ended");
    }

    _probeBusy() {
        return !!this.host._probeCoordinator?.anyActive() || !!this.host.debugLaunch?.liveSession?.();
    }

    // Managed debug server first, then the live-watch session; blocked while a server is starting or multicore.
    _hasExactBlock(settings) {
        try {
            return resolveControlBlock({ settings, symbols: this._readElf(settings).symbols }).exact;
        } catch {
            return false;
        }
    }

    _selectHost(settings = this._runSettings) {
        const managed = this.host.debugLaunch?.managedServer;
        if (managed && !managed.stopped) {
            if (managed.capabilities?.runtimeRead === false) return { blocked: "multicore" };
            if (
                !managed.ready ||
                this.host.debugLaunch?.starting ||
                this.host.debugLaunch?.lifecycle?.pending ||
                this._debugTransitionSession === managed
            )
                return { blocked: "debug-starting" };
            return { session: managed, source: "debug-server" };
        }
        if (this.host._sampling?.running && this.host._sampling.session) {
            const session = this.host._sampling.session;
            if (this.host._sampling.closing) return null;
            const rttFacet = this._sessionRttFacet(session);
            if (
                rttFacet?.requiresWritableAndExactBlock === true &&
                (!session.canWrite || !this._hasExactBlock(settings || this._settings()))
            )
                return null;
            if (session.capabilities?.rtt === false) {
                const customError =
                    typeof rttFacet?.incompatibleSamplingError === "function"
                        ? rttFacet.incompatibleSamplingError(session)
                        : null;
                return customError
                    ? { blocked: "sampling-error", error: customError }
                    : { blocked: "sampling-incompatible" };
            }
            return { session, source: "live-watch" };
        }
        return null;
    }

    async _resumeOwnSession() {
        try {
            await this._startOwnSession();
        } catch (error) {
            if (this.state === "stop-failed") return;
            this.error = formatRttError(error);
            // Only remain pending-host when another probe operation holds the probe (so its release will trigger
            // reconcile again). Other errors would otherwise stay permanently stuck in pending-host.
            if (error?.code === "PROBE_BUSY" || (error?.retryable && this._probeBusy())) this._postStatus();
            else await this._stopInternal("resume-failed");
            return;
        }
        this._ownSessionIntent = false;
        await this._attach();
    }

    _settings() {
        if (this._rttSettings) return this._rttSettings() || {};
        const configuration = frontendConfiguration(this._vscode);
        return {
            controlBlockAddress: configuration.get("rtt.controlBlockAddress"),
            searchRange: configuration.get("rtt.searchRange"),
            channels: configuration.get("rtt.channels", [0]),
            pollingIntervalMs: configuration.get("rtt.pollingIntervalMs", 10),
            encoding: configuration.get("rtt.encoding", "utf-8")
        };
    }

    // A configured address needs no ELF. Without a usable ELF the ranges still apply, except while it is reloading:
    // its symbol may be the exact answer, so that failure retries.
    _readElf(settings) {
        const address = settings.controlBlockAddress;
        if (address !== undefined && address !== null && address !== "") return {};
        try {
            return this.host.readElfSymbols?.() || {};
        } catch (error) {
            if (!TRANSIENT_ELF_ERRORS.includes(error?.code)) return {};
            throw Object.assign(error, { retryable: true });
        }
    }

    // Location priority from the audit: configured address, ELF symbol, configured range, writable ELF sections,
    // linker RAM regions. The region analysis reads linker and map files, so it only runs when everything above it
    // failed.
    async _resolveBlock(settings) {
        const elf = this._readElf(settings);
        const inputs = { settings, symbols: elf.symbols, sections: elf.memory?.sections };
        try {
            return resolveControlBlock(inputs);
        } catch (error) {
            if (error.code !== "RTT_CONTROL_BLOCK_UNKNOWN") throw error;
            return resolveControlBlock({ ...inputs, regions: await this._fetchRegions() });
        }
    }

    async _fetchRegions() {
        if (this._ramRegions) return this._ramRegions();
        try {
            const result = await this.host._getMemoryAnalysisController().service.analyze({});
            return result?.regions || null;
        } catch {
            return null;
        }
    }

    // Runs one attachment. Returns the terminal failure, if any, instead of throwing: callers that fire and forget
    // (session changes) must not produce unhandled rejections.
    _attach(interrupts = this._interrupts) {
        const run = ++this._attachRun;
        this._transport = null;
        this.state = "starting";
        this.reason = null;
        this._yieldOperation = null;
        this.error = null;
        this._startAttempts = 0;
        this._retry = null;
        this._postStatus();
        return this._attemptStart(run, true, interrupts);
    }

    // `rtt start` searches once, so a miss repeats it; once found, an empty listing only polls the listing.
    async _attemptStart(run, fullStart, interrupts = this._interrupts) {
        try {
            this._transport ||= this._resolveTransport(this._hostSession);
            const result = fullStart
                ? await this._startRtt(interrupts)
                : await this._transport.listChannels(this._session());
            if (!result) return null;
            this.channels = result.channels;
            if (result.channels?.up?.length)
                this.firmwareChannels = result.channels.up.map(({ index, name, size }) => ({ index, name, size }));
            if (!result.channels?.up?.length)
                return await this._scheduleStartRetry(run, false, "waiting for the firmware to configure its channels");
            const up = this._selectChannels(result.channels);
            if (!up.length)
                return await this._scheduleStartRetry(
                    run,
                    false,
                    "None of the selected RTT up channels are configured",
                    "RTT_UNKNOWN_CHANNEL"
                );
            const unapplied = this._modeOverrides().filter((entry) => this.missingChannels.includes(entry.index));
            if (unapplied.length)
                return await this._scheduleStartRetry(
                    run,
                    false,
                    `waiting for RTT channels ${unapplied.map((entry) => entry.index).join(", ")} before applying modes`,
                    "RTT_UNKNOWN_CHANNEL"
                );
            await this._startChannels(run, up);
            return null;
        } catch (error) {
            if (error?.retryable || TRANSIENT_HOST_ERRORS.includes(error?.code))
                return this._scheduleStartRetry(run, true, error.message);
            const stopFailure = await this._fail(error);
            return stopFailure || error;
        }
    }

    // Searches the resolved block slice by slice. Returns the start result, or null when a stop or yield interrupted
    // the search; its queued task follows at once.
    async _startRtt(interrupts) {
        if (this._interrupts !== interrupts) return null;
        const settings = this._runSettings;
        this._block = await this._resolveBlock(settings);
        if (this._interrupts !== interrupts) return null;
        if (this._modeOverrides().length) {
            if (!this._block.exact)
                throw rttError(
                    "RTT_EXACT_ADDRESS_REQUIRED",
                    "Channel modes require an exact RTT address or ELF symbol"
                );
            this._assertModeIdentity();
        }
        const result = await this._transport.startBlock(this._session(), {
            block: this._block,
            pollingIntervalMs: settings.pollingIntervalMs,
            isInterrupted: () => this._interrupts !== interrupts
        });
        if (
            this._transport?.updatesExactBlockFromStartResult === true &&
            !this._block.exact &&
            Number.isSafeInteger(result?.address)
        )
            this._block = { source: this._block.source, address: result.address, size: 72, exact: true };
        return result;
    }

    // Backoff ladder over _attemptStart. timeoutCode names what the exhausted ladder failed on.
    async _scheduleStartRetry(run, fullStart, reason, timeoutCode = "RTT_START_TIMEOUT") {
        this._startAttempts++;
        const mayBeHalted =
            this._origin === "auto" || (this.source === "debug-server" && timeoutCode === "RTT_START_TIMEOUT");
        const maxAttempts = mayBeHalted && this._block?.exact ? HALTED_START_MAX_ATTEMPTS : START_MAX_ATTEMPTS;
        if (this._startAttempts > maxAttempts) {
            const error = rttError(timeoutCode, `RTT gave up after ${maxAttempts} attempts: ${reason}`);
            const stopFailure = await this._fail(error);
            return stopFailure || error;
        }
        const delayMs = Math.min(
            START_FIRST_DELAY_MS * START_BACKOFF_FACTOR ** (this._startAttempts - 1),
            START_MAX_DELAY_MS
        );
        this._retry = { attempts: this._startAttempts, delayMs, reason };
        this._postStatus();
        this._retryTimer = this.clock.schedule(() => {
            this._retryTimer = null;
            void this._enqueue(async () => {
                if (run === this._attachRun && this.state === "starting") await this._attemptStart(run, fullStart);
            });
        }, delayMs);
        return null;
    }

    // The firmware may configure more channels a moment later, so an empty result is retried by the caller and a
    // partial one proceeds with the missing channels reported in the status.
    _selectChannels(channels) {
        const selected = this._runSettings?.channels;
        if (selected === undefined) {
            this.missingChannels = [];
            return channels.up.slice(0, this._transport?.maxChannels || MAX_SERVER_COMMANDS);
        }
        const indices = selected.map((entry) => entry.index);
        const available = new Set(channels.up.map((channel) => channel.index));
        this.missingChannels = indices.filter((channel) => !available.has(channel));
        return channels.up.filter((channel) => indices.includes(channel.index));
    }

    async _startChannels(run, up) {
        this.channels = {
            ...this.channels,
            up: up.map((channel) => {
                const selected = this._runSettings.channels?.find((entry) => entry.index === channel.index);
                const desiredMode = selected?.mode;
                return {
                    ...channel,
                    ...(desiredMode === undefined ? {} : { desiredMode }),
                    modeState: desiredMode === undefined ? "firmware" : "pending",
                    format: selected?.format ?? "text",
                    encoding: selected?.encoding ?? this._runSettings.encoding ?? "utf-8",
                    downChannel: selected?.down ?? channel.index
                };
            })
        };
        let opened = false;
        const onOpened = ({ servers = [] } = {}) => {
            if (opened || run !== this._attachRun || this.state !== "starting") return;
            opened = true;
            this._servers = servers;
            const generation = ++this._bufferGeneration;
            this._buffers = new Map(up.map((channel) => [channel.index, new RttBuffer({ generation })]));
            this._decodedBuffers = new Map(
                this.channels.up
                    .filter((channel) => channel.format === "defmt")
                    .map((channel) => [channel.index, new RttBuffer({ generation })])
            );
            this._rates = new Map(
                up.map((channel) => [channel.index, { bytes: 0, time: this.clock.monotonicMs(), rate: null }])
            );
            this._stallWatch.clear();
            this.targetTelemetry = {
                available: false,
                reason: this._block.exact ? "RTT_TELEMETRY_PENDING" : "RTT_EXACT_ADDRESS_REQUIRED",
                sampledAt: null,
                channels: []
            };
            this.state = "running";
            this.error = null;
            this._retry = null;
            this._postStatus();
            if (this._modeOverrides().length) {
                this._modeConnectTimer = this.clock.schedule(() => {
                    this._modeConnectTimer = null;
                    void this._enqueue(async () => {
                        if (
                            run !== this._attachRun ||
                            !this.channels?.up.some((channel) => channel.modeState === "pending")
                        )
                            return;
                        await this._fail(
                            rttError(
                                "RTT_CHANNEL_DISCONNECTED",
                                "RTT receiver connections did not become ready before the mode deadline"
                            )
                        );
                    });
                }, MODE_CONNECT_TIMEOUT_MS);
            }
            this._scheduleMetrics(run);
        };
        await this._startDefmtDecoders(run, this.channels.up);
        if (run !== this._attachRun || this.state !== "starting") return;
        const result = await this._transport.openChannels(this._session(), {
            up: this.channels.up,
            down: this.channels.down || [],
            onOpened,
            isActive: () => run === this._attachRun && this.state === "running",
            onConnected: (channel) => {
                if (run !== this._attachRun || this.state !== "running") return;
                this._recoveredChannels.delete(channel);
                this._postStatus();
                if (this._modeOverrides().length) {
                    const interrupts = this._interrupts;
                    void this._enqueue(() => this._applyModes(run, interrupts));
                }
            },
            onData: (channel, chunk) => {
                if (!opened || run !== this._attachRun || this.state !== "running") return;
                const buffer = this._buffers.get(channel);
                if (!buffer) return;
                buffer.append(chunk);
                this._stallRecovered = false;
                const decoder = this._defmtDecoders.get(channel);
                if (decoder) {
                    decoder.feed(chunk);
                }
                this._notifyData(channel);
            },
            onChannelLost: (channel, error) => {
                void this._enqueue(() => {
                    if (run !== this._attachRun || this.state !== "running") return;
                    if (this._usesTargetEpochControl()) {
                        const recoverable = this._transport?.recoverableChannelLostCodes || [];
                        if (error?.details?.resultUnknown || !recoverable.includes(error?.code))
                            return this._fail(error);
                    }
                    return this._usesTargetEpochControl() || this._transport?.recoversChannelLostViaStall === true
                        ? this._recoverStall(run, channel, error)
                        : this._recoverChannel(run, channel);
                });
            }
        });
        if (!opened) onOpened(result || {});
    }

    async _nativeControl(operation, options = {}, expectedTargetEpoch = this._session().targetEpoch) {
        const session = this._session();
        if (session.targetEpoch !== expectedTargetEpoch)
            throw rttError("RTT_IDENTITY_CHANGED", "RTT target changed before the operation");
        const router = this._router();
        if (typeof router?.assertSessionCurrent === "function") {
            router.assertSessionCurrent(session, {
                probeConnectionService: this.host._probeConnectionService,
                purpose: "rtt"
            });
        } else {
            this.host._probeConnectionService?.assertCurrent?.(session);
        }
        let ranges = [];
        try {
            ranges = writableRamSectionRanges(this._readElf({}).memory?.sections);
        } catch (error) {
            if (!this._runSettings?.controlBlockAddress) throw error;
        }
        const result = await session.rttControl({
            operation,
            block: this._block,
            ranges,
            ...options,
            expectedTargetEpoch
        });
        if (session !== this._hostSession || session.targetEpoch !== expectedTargetEpoch)
            throw rttError("RTT_IDENTITY_CHANGED", "RTT target changed during the operation");
        return result;
    }

    _modeOverrides() {
        return this._runSettings?.channels?.filter((channel) => channel.mode !== undefined) || [];
    }

    // Reuse writeExecution's physical-session identity validation; automatic following cannot transfer write intent
    // to a different probe, target, or selected ELF. Settings are frozen, but these selections remain live.
    _assertModeIdentity() {
        if (this._origin !== "user")
            throw rttError("RTT_MODE_REQUIRES_UI_START", "Start RTT from VS Code to apply configured channel modes");
        const session = this._session();
        if (!this.host._writes?.sessionConnection)
            throw rttError("RTT_MODE_TARGET_CHANGED", "The active RTT write connection cannot be verified");
        const connection = this.host._writes.sessionConnection(session);
        const state = this.host._context.workspaceState;
        const elf = this._readElf({});
        const identity = JSON.stringify({
            connection,
            ...(this._usesTargetEpochControl() ? { targetEpoch: session.targetEpoch } : {}),
            probe: state.get(CACHE_KEYS.debugger),
            target: state.get(CACHE_KEYS.mcuCore),
            elfPath: state.get(CACHE_KEYS.elfPath),
            elfSha256: elf?.elf?.sha256 ?? null,
            address: this._block.address
        });
        if (this._modeIdentity && this._modeIdentity !== identity)
            throw rttError(
                "RTT_MODE_TARGET_CHANGED",
                "RTT target identity changed; manually restart RTT to apply modes"
            );
        this._modeIdentity = identity;
    }

    _receiversReady() {
        return this._transport?.allReceiversReady ? this._transport.allReceiversReady() : true;
    }

    async _applyModes(run, interrupts) {
        if (run !== this._attachRun || interrupts !== this._interrupts || this.state !== "running") return;
        const pending = this.channels.up.filter((channel) => channel.modeState === "pending");
        if (!pending.length || !this._receiversReady()) return;
        const completed = [];
        try {
            if (typeof this._transport?.setMode !== "function") {
                throw rttError("BACKEND_UNSUPPORTED", "Active RTT transport does not support channel mode overrides");
            }
            for (const channel of pending) {
                if (run !== this._attachRun || interrupts !== this._interrupts || !this._receiversReady()) return;
                this._assertModeIdentity();
                const result = await this._transport.setMode(this._session(), {
                    block: this._block,
                    channel: channel.index,
                    mode: channel.desiredMode
                });
                if (run !== this._attachRun) return;
                this._assertModeIdentity();
                Object.assign(channel, result.channel, { modeState: "applied" });
                completed.push(channel.index);
            }
            if (this._modeConnectTimer !== null) {
                this.clock.cancel(this._modeConnectTimer);
                this._modeConnectTimer = null;
            }
            this._postStatus();
        } catch (error) {
            if (error?.code === "PROBE_CONNECTION_BUSY_TIMEOUT" && this._modeConnectTimer !== null) {
                if (this._retryTimer !== null) this.clock.cancel(this._retryTimer);
                this._retryTimer = this.clock.schedule(() => {
                    this._retryTimer = null;
                    void this._enqueue(() => this._applyModes(run, interrupts));
                }, MODE_BUSY_RETRY_MS);
                return;
            }
            // Never feed a write failure back into startup's retry ladder, including an acknowledged but unverified write.
            error.retryable = false;
            error.details = { ...error.details, completedChannels: completed };
            await this._fail(error);
        }
    }

    _scheduleMetrics(run) {
        if (this._metricsTimer !== null || this.state !== "running" || run !== this._attachRun) return;
        this._metricsTimer = this.clock.schedule(() => {
            this._metricsTimer = null;
            if (run !== this._attachRun || this.state !== "running") return;
            this._updateRates();
            this._postStatus();
            if (!this._metricsBusy && !this._queued) {
                this._metricsBusy = true;
                void this._sampleTarget(run).finally(() => {
                    this._metricsBusy = false;
                });
            }
            this._scheduleMetrics(run);
        }, METRICS_INTERVAL_MS);
    }

    _updateRates() {
        const now = this.clock.monotonicMs();
        for (const [channel, buffer] of this._buffers) {
            const previous = this._rates.get(channel);
            const elapsed = previous ? now - previous.time : 0;
            this._rates.set(channel, {
                bytes: buffer.end,
                time: now,
                rate: elapsed > 0 ? ((buffer.end - previous.bytes) * 1000) / elapsed : null
            });
        }
    }

    async _sampleTarget(run) {
        const session = this._hostSession;
        if (!this._block?.exact) return;
        if (typeof this._transport?.readTelemetry !== "function") {
            this.targetTelemetry = {
                available: false,
                reason: "RTT_TELEMETRY_UNSUPPORTED",
                sampledAt: null,
                channels: []
            };
            return;
        }
        // A pending sample may outlive a timer cycle; stop showing a previous sample as current while it waits.
        this.targetTelemetry = { available: false, reason: "RTT_TELEMETRY_PENDING", sampledAt: null, channels: [] };
        try {
            const { snapshot } = await this._transport.readTelemetry(session, {
                block: this._block,
                channels: this.channels.up.map((channel) => channel.index)
            });
            if (run !== this._attachRun || session !== this._hostSession || this.state !== "running") return;
            if (!snapshot?.channels) throw rttError("RTT_TARGET_INVALID", "RTT target snapshot is unavailable");
            if (session.targetEpoch !== undefined && snapshot.targetEpoch !== session.targetEpoch)
                throw rttError("LIVE_READ_CANCELLED", "RTT target changed before the snapshot was delivered");
            this.targetTelemetry = { available: true, reason: null, sampledAt: this.clock.now(), ...snapshot };
            for (const observed of snapshot.channels) {
                const channel = this.channels.up.find((entry) => entry.index === observed.index);
                if (!channel) continue;
                Object.assign(channel, { flags: observed.flags, mode: observed.mode, size: observed.size });
                if (channel.modeState !== "pending")
                    channel.modeState =
                        channel.desiredMode === undefined
                            ? "firmware"
                            : channel.desiredMode === observed.mode
                              ? "applied"
                              : "mismatch";
            }
            if (this._transport?.supportsStallWatchdog !== false) this._watchStall(run, snapshot.channels);
        } catch (error) {
            if (run !== this._attachRun || session !== this._hostSession || this.state !== "running") return;
            this.targetTelemetry = {
                available: false,
                reason: error.code || "RTT_TARGET_INVALID",
                sampledAt: null,
                channels: []
            };
        }
        this._postStatus();
    }

    // Counts the samples in which a channel's target buffer holds data that neither OpenOCD (read offset) nor the host
    // (bytes received) moved. A sample with no waiting data, or any progress, starts the count again. Only an exact
    // control block is sampled, so a scanned block has no watchdog.
    _watchStall(run, observed) {
        const now = this.clock.monotonicMs();
        const quietMs = Math.max(STALL_MIN_MS, STALL_POLLING_FACTOR * (this._runSettings?.pollingIntervalMs ?? 0));
        for (const { index, readOffset, usedBytes } of observed) {
            const buffer = this._buffers.get(index);
            if (!buffer || !Number.isSafeInteger(readOffset) || !(usedBytes > 0)) {
                this._stallWatch.delete(index);
                continue;
            }
            const previous = this._stallWatch.get(index);
            if (!previous || previous.readOffset !== readOffset || previous.received !== buffer.end) {
                this._stallWatch.set(index, { readOffset, received: buffer.end, since: now, samples: 0 });
                continue;
            }
            previous.samples++;
            if (previous.samples >= STALL_SAMPLES && now - previous.since >= quietMs) {
                this._stallWatch.clear();
                void this._enqueue(() => this._recoverStall(run, index));
                return;
            }
        }
    }

    // A stalled stream gets one fresh `rtt stop` and `rtt start` on the same session. A stream that stalls again before
    // any byte arrived ends the run instead of restarting in a loop.
    async _recoverStall(run, channel, causeError = null) {
        if (run !== this._attachRun || this.state !== "running") return;
        if (this._stallRecovered) {
            await this._fail(
                causeError && causeError.code
                    ? causeError
                    : rttError(
                          "RTT_STREAM_STALLED",
                          `RTT channel ${channel} holds data on the target that is not read`,
                          {
                              channel
                          }
                      )
            );
            return;
        }
        this._stallRecovered = true;
        this.recovery = { reason: "stalled", channel, at: this.clock.now() };
        try {
            this.onBeforeStop(); // Drain terminal/log cursors before the attachment's buffers disappear.
        } catch {
            /* A terminal consumer must not prevent the restart. */
        }
        this._attachRun++;
        this._cancelTimers();
        await this._detachRtt();
        await this._attach();
    }

    // A data port that stays closed means the transport no longer serves the channel. One fresh attachment restarts
    // RTT and its channels; a channel that still cannot connect after that ends the run instead of leaving it dead.
    async _recoverChannel(run, channel) {
        if (run !== this._attachRun || this.state !== "running") return;
        if (this._recoveredChannels.has(channel)) {
            await this._fail(rttError("RTT_CHANNEL_DISCONNECTED", `RTT channel ${channel} lost its data connection`));
            return;
        }
        this._recoveredChannels.add(channel);
        this.recovery = { reason: "channel-lost", channel, at: this.clock.now() };
        this._ownSessionIntent ||= !!this._ownSession;
        await this._detachToPending("channel-lost");
        await this._reconcile();
    }

    // Starts the lightweight standalone session RTT owns when no other session holds the probe.
    async _startOwnSession() {
        const router = this._router();
        const resolved = router.requireOperation("rtt");
        if (
            typeof resolved.facet.prepareOwnSessionOptions !== "function" ||
            typeof resolved.facet.createOwnSession !== "function"
        )
            throw rttError("BACKEND_UNSUPPORTED", `Backend ${resolved.backend.id} requires a running host for RTT`);
        if (
            this.host._downloadRunning ||
            this.host._chipInfoRunning ||
            this.host.debugLaunch?.starting ||
            this.host.debugLaunch?.liveSession?.()
        )
            throw probeBusy("The debug probe is busy with another operation");
        const lease = this.host._probeCoordinator.acquire("rtt");
        this._lease = lease;
        try {
            let session;
            const handlers = {
                onConnectionConfirmed: () => {
                    const policy = sessionPolicyFor(session);
                    if (
                        policy.recordConnectionSuccess === true &&
                        session?.capabilities?.recordConnectionSuccess !== false &&
                        session?.options?.recordConnectionSuccess !== false &&
                        !lease.released &&
                        this._ownSession === session
                    )
                        void this.host._probeConnectionService.recordSuccess(session.options);
                },
                onDisconnect: () => {
                    void this._enqueue(async () => {
                        if (this._ownSession === session && this.state !== "stop-failed")
                            await this._stopInternal("host-lost");
                    });
                }
            };
            const assertCurrent = () => {
                if (lease.released) throw rttError("RTT_CANCELLED", "The RTT session was cancelled");
                router.assertOperationCurrent(resolved, "rtt");
                if (!this.host._backendRouter) this.host._samplingConfiguration?.assertAvailable?.("rtt");
            };
            const start = async (route, options) => {
                assertCurrent();
                session = route.facet.createOwnSession(options, handlers, this._ManagedOpenOcdSession);
                this._ownSession = session;
                await session.start();
                assertCurrent();
            };
            assertCurrent();
            const options = {
                ...(await resolved.facet.prepareOwnSessionOptions({
                    host: this.host,
                    deferTclPort: resolved.facet.deferTclPort === true
                })),
                backendId: resolved.backend.id
            };
            if (typeof router.tryAdoptPreparedRtt === "function") {
                const exactBlock = this._hasExactBlock(this._runSettings);
                const adopted = await router.tryAdoptPreparedRtt(resolved.backend, options, { exactBlock });
                if (adopted?.options && typeof adopted.facet?.createOwnSession === "function") {
                    try {
                        await start(adopted, adopted.options);
                        adopted.facet.validateOwnSession?.(session);
                    } catch (error) {
                        if (!session || !adopted.isFallbackError?.(error)) throw error;
                        if ((await session.stop({ discardPending: true })) === false) throw this._exitUnconfirmed();
                        session = this._ownSession = null;
                    }
                }
            }
            if (!session) {
                const finalOptions =
                    typeof resolved.facet.finalizeOwnSessionOptions === "function"
                        ? await resolved.facet.finalizeOwnSessionOptions(options, { host: this.host })
                        : options;
                await start(resolved, finalOptions);
                resolved.facet.validateOwnSession?.(session);
            }
            this._hostSession = session;
            this.source = "own-session";
        } catch (error) {
            try {
                await this._stopOwnSession();
            } catch {
                throw this._recordExitUnconfirmed("start-failed");
            }
            throw error;
        }
    }

    async _fail(error) {
        this.error = formatRttError(error);
        return this._stopInternal("start-failed");
    }

    async _detachToPending(reason) {
        const failure = await this._stopInternal(reason, "pending-host");
        if (!failure) this._armSettle();
        return failure;
    }

    _exitUnconfirmed() {
        return rttError(
            "PROBE_EXIT_UNCONFIRMED",
            "OpenOCD exit is unconfirmed. The probe remains reserved; retry Stop."
        );
    }

    _recordExitUnconfirmed(reason) {
        const failure = this._exitUnconfirmed();
        this.state = "stop-failed";
        this.reason = reason;
        this.error = { code: failure.code, message: failure.message };
        this._postStatus();
        return failure;
    }

    async _stopInternal(reason, nextState = "stopped") {
        if (this.state === "stopped") return;
        try {
            this.onBeforeStop(); // Drain terminal/log cursors before the attachment's buffers disappear.
        } catch {
            /* A terminal consumer must not prevent releasing the probe. */
        }
        this._attachRun++; // Retries and socket handlers from the previous attachment go quiet.
        this._cancelTimers();
        this.state = nextState;
        this.reason = reason;
        if (reason === "user-stopped") this.error = null;
        if (nextState === "stopped") {
            this._ownSessionIntent = false;
            this._yieldOperation = null;
            this._recoveredChannels.clear();
            this._stallRecovered = false;
            this._runSettings = null;
            this._origin = null;
            this._modeIdentity = null;
        }
        try {
            await this._detach();
        } catch {
            return this._recordExitUnconfirmed(reason);
        }
        this._postStatus();
    }

    // Teardown order: stop reading data, stop the RTT servers and RTT itself while the Tcl session is alive, then
    // stop a session we own and release its lease.
    async _detach() {
        await this._detachRtt();
        this._hostSession = null;
        this.source = null;
        await this._stopOwnSession();
    }

    async _stopOwnSession() {
        if (this._ownSession && (await this._ownSession.stop()) === false) throw this._exitUnconfirmed();
        this._ownSession = null;
        if (this._lease) {
            this._lease.release();
            this._lease = null;
        }
    }

    // The attachment without its host: a restart keeps the session and its lease.
    async _detachRtt() {
        await this._stopDefmtDecoders();
        if (this._transport?.close) {
            await this._transport.close(this._hostSession);
        }
        this._buffers.clear();
        this._decodedBuffers.clear();
        this._rates.clear();
        this._stallWatch.clear();
        this.targetTelemetry = { available: false, reason: "RTT_NOT_RUNNING", sampledAt: null, channels: [] };
        this._servers = [];
        this.channels = null;
        this.missingChannels = [];
        this._block = null;
        this._retry = null;
        this._startAttempts = 0;
    }

    _publicChannels() {
        if (!this.channels || !this._defmtDecoders.size) return this.channels;
        return {
            ...this.channels,
            up: this.channels.up.map((channel) => {
                const decoder = this._defmtDecoders.get(channel.index);
                return decoder ? { ...channel, defmt: decoder.stats() } : channel;
            })
        };
    }

    _notifyData(channel) {
        try {
            this.onData(channel);
        } catch {
            /* A data consumer must not break the transport. */
        }
        for (const listener of [...this._dataListeners]) {
            try {
                listener(channel);
            } catch {
                /* Listener errors must not break the transport. */
            }
        }
    }

    _defmtElf() {
        let info = null;
        try {
            info = this.host.readElfSymbols?.() || null;
        } catch (error) {
            if (TRANSIENT_ELF_ERRORS.includes(error?.code)) throw Object.assign(error, { retryable: true });
        }
        const elfPath = String(
            info?.elf?.path || this.host._context?.workspaceState?.get(CACHE_KEYS.elfPath) || ""
        ).trim();
        if (!elfPath) throw rttError("RTT_DEFMT_ELF_REQUIRED", "Select a firmware ELF to decode defmt RTT output");
        return { elfPath, elfSha256: String(info?.elf?.sha256 || "") };
    }

    async _startDefmtDecoders(run, up) {
        await this._stopDefmtDecoders();
        const defmtChannels = up.filter((channel) => channel.format === "defmt");
        if (!defmtChannels.length) return;
        const { elfPath, elfSha256 } = this._defmtElf();
        let executable;
        if (this._resolveDefmtHelper) {
            try {
                executable = await this._resolveDefmtHelper();
            } catch (error) {
                throw rttError(
                    "RTT_DEFMT_HELPER_UNAVAILABLE",
                    error?.message || "The emberprobe-probe-rs helper is required to decode defmt RTT output",
                    error?.code ? { causeCode: error.code } : undefined
                );
            }
        }
        if (run !== this._attachRun || this.state !== "starting") return;
        for (const channel of defmtChannels) {
            const decoder = this._createDefmtDecoder({
                executable,
                elfPath,
                elfSha256,
                clock: this.clock,
                onText: (text) => {
                    if (run !== this._attachRun || this.state !== "running") return;
                    const decoded = this._decodedBuffers.get(channel.index);
                    if (!decoded) return;
                    decoded.append(Buffer.from(text, "utf8"));
                    this._notifyData(channel.index);
                },
                onError: (error) => {
                    void this._enqueue(() =>
                        run === this._attachRun && this.state === "running" ? this._fail(error) : undefined
                    );
                }
            });
            this._defmtDecoders.set(channel.index, decoder);
            try {
                await decoder.start();
            } catch (error) {
                await this._stopDefmtDecoders();
                throw error;
            }
            if (run !== this._attachRun || this.state !== "starting") {
                await this._stopDefmtDecoders();
                return;
            }
        }
    }

    async _stopDefmtDecoders() {
        const decoders = [...this._defmtDecoders.values()];
        this._defmtDecoders.clear();
        for (const decoder of decoders) {
            try {
                await decoder.stop();
            } catch {
                /* Teardown must not prevent releasing the probe. */
            }
        }
    }

    _armSettle() {
        this._cancelSettle();
        this._settleTimer = this.clock.schedule(() => {
            this._settleTimer = null;
            void this._enqueue(() => this._settle());
        }, PENDING_SETTLE_MS);
    }

    _cancelSettle() {
        if (this._settleTimer === null) return;
        this.clock.cancel(this._settleTimer);
        this._settleTimer = null;
    }

    _cancelTimers() {
        this._cancelSettle();
        if (this._modeConnectTimer !== null) {
            this.clock.cancel(this._modeConnectTimer);
            this._modeConnectTimer = null;
        }
        if (this._metricsTimer !== null) {
            this.clock.cancel(this._metricsTimer);
            this._metricsTimer = null;
        }
        if (this._retryTimer !== null) {
            this.clock.cancel(this._retryTimer);
            this._retryTimer = null;
        }
        this._transport?.cancelTimers?.();
    }

    _session() {
        if (!this._hostSession)
            throw rttError("RTT_NOT_RUNNING", "The RTT host session is gone", { state: this.state });
        return this._hostSession;
    }

    _postStatus() {
        const current = this.status();
        try {
            this.onStatus(current);
        } catch {
            /* A status consumer must not break the controller. */
        }
        for (const listener of [...this._statusListeners]) {
            try {
                listener(current);
            } catch {
                /* Listener errors must not break the controller. */
            }
        }
    }
}

module.exports = { RttController };
