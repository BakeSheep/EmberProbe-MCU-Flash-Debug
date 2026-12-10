"use strict";
const { isSupportedDebugSession } = require("./debugConfiguration");
const { withWriteAccessStatus } = require("../writeAccess");
const {
    DEFAULT_FREQUENCY_HZ,
    MAX_FREQUENCY_HZ,
    frequencyHzFromInterval,
    intervalMsFromHz,
    clampSamplingIntervalMs,
    normalizeFrequencyHz
} = require("../samplingFrequency");
const {
    XRDAP_SAMPLING_LIMITS,
    hasConnectedXrDapProbe,
    canKeepXrDapSession,
    canUpgradeToXrDapSession,
    deliverRawSampleFrames
} = require("../xrdapControllerHelper");
const { writeConnectionIdentity } = require("../writeAuthorization");
const { serializeError, toUiError } = require("./errorEnvelope");
const {
    startStandaloneSamplingSession,
    stopStandaloneSampling,
    stopSamplingSession,
    exitUnconfirmed
} = require("./samplingSessionLauncher");
const { collectRuntimeHistoryLeaves } = require("./liveWatchService");
const { RuntimeSampleHold } = require("./runtimeSampleHold");
const { HostLoopDelay } = require("./hostLoopDelay");
const { assertNativeElf, nativeElfMatches } = require("./nativeSamplingService");
const {
    validateManagedReadPlan,
    partitionManagedReadPlan,
    MAX_DEBUG_READ_BYTES,
    MAX_DEBUG_READ_COMMANDS
} = require("../liveWatchReadPlan");
const elfSymbols = require("../elfSymbols");
const validation = require("../validation");
const {
    buildActiveReadPlan,
    openWatchItems,
    debugReadPlanKey,
    filterRuntimeRamPlan,
    runtimePointerRanges,
    runtimeWritableRanges,
    writableRamSectionRanges
} = require("./liveWatchService");
const { normalizeAdapterSpeed } = require("../hardware/probeConnection");
const { clampManualSamplingSpeedKhz, isValidManualSamplingSpeedKhz } = require("../samplingSpeed");
const { CACHE_KEYS } = require("../cacheKeys");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { DEFAULT_SAMPLING_LIMITS, normalizeTelemetryMetrics } = require("../backends/contract");

// Waveform sampling without a rate cap (the slider's "Max rate" notch), remembered per workspace.
const UNLIMITED_SAMPLING_STATE_KEY = "liveWatch.unlimitedSampling";
// Waveform runtime objects read only the parts their view opened (default) or everything parsed.
const POINTER_EXPANDED_ONLY_STATE_KEY = "liveWatch.pointerExpandedOnly";
// Last user-chosen manual SWD clock (kHz) for restoring when toggling adaptive clock off before running.
const MANUAL_SAMPLING_SPEED_STATE_KEY = "liveWatch.manualSamplingSpeedKhz";
// A pending webview batch keeps one sample per name (latest wins), so one message never carries an
// older and a newer state of the same variable.
function latestByName(pending, next) {
    return [...new Map([...(pending || []), ...(next || [])].map((sample) => [sample.name, sample])).values()];
}

function assertSamplingFrequency(frequencyHz, limits = DEFAULT_SAMPLING_LIMITS) {
    const minHz = limits?.minFrequencyHz ?? DEFAULT_SAMPLING_LIMITS.minFrequencyHz;
    const maxHz = limits?.maxFrequencyHz ?? DEFAULT_SAMPLING_LIMITS.maxFrequencyHz;
    if (
        typeof frequencyHz !== "number" ||
        !Number.isFinite(frequencyHz) ||
        frequencyHz < minHz ||
        frequencyHz > maxHz ||
        Math.abs(frequencyHz * 10 - Math.round(frequencyHz * 10)) > 1e-8
    )
        throw Object.assign(new Error(`Sampling frequency must be ${minHz} to ${maxHz} Hz in 0.1 Hz steps`), {
            code: "INVALID_SAMPLE_FREQUENCY"
        });
}

// Live sampling for the sidebar and the chart panels: which variables each consumer reads, how the merged plan reaches
// the sampling session or the debug server, and the decode types of each consumer; the sampling session's lifecycle
// and how samples reach the views. host is the MainViewProvider; vscode and ManagedOpenOcdSession come from it so tests
// can replace them.
class LiveWatchController {
    /**
     * @param {any} host
     * @param {{ vscode?: any, ManagedOpenOcdSession?: any, frequencyHz?: number, unlimited?: boolean,
     *     pointerExpandedOnly?: boolean, manualSamplingSpeedKhz?: number, clock?: typeof SYSTEM_CLOCK }} [settings]
     */
    constructor(
        host,
        {
            vscode,
            ManagedOpenOcdSession,
            frequencyHz = DEFAULT_FREQUENCY_HZ,
            unlimited = false,
            pointerExpandedOnly = true,
            manualSamplingSpeedKhz = 2000,
            clock = SYSTEM_CLOCK
        } = {}
    ) {
        this.host = host;
        this._vscode = vscode;
        this._ManagedOpenOcdSession = ManagedOpenOcdSession;
        this.frequencyHz = frequencyHz;
        this.intervalMs = intervalMsFromHz(frequencyHz);
        this._unlimitedRequested = unlimited === true;
        this.pointerExpandedOnly = pointerExpandedOnly !== false;
        this.lastManualSpeedKhz = clampManualSamplingSpeedKhz(manualSamplingSpeedKhz, 2000);
        this.lastAdaptiveSpeedKhz = null;
        this.session = null;
        this._drainingSession = null;
        this.stopPromise = null;
        this.closing = false;
        this.intent = false;
        this.consumers = new Set();
        // Set while this controller writes the frequency setting, so the configuration event does not apply it again.
        this.savingFrequency = false;
        this.savingSamplingSpeed = false;
        this._hostLoopDelay = null;
        this._runtimeDeniedKey = "";
        this._runtimeOverBudgetKey = "";
        this._runtimeRamCache = null;
        this._consumerTypesCache = null;
        this._compositeMapsCache = null;
        this.clock = clock;
        this._sidebarFrames = [];
        this._sidebarTimer = null;
        this.lastDisconnect = null;
        this.lastStartError = null;
    }
    // A new ELF has other RAM sections.
    invalidateRuntimeRam() {
        this._runtimeRamCache = null;
        const session = this.nativeVariableSession();
        if (!session) return;
        session.setSamplingEnabled(false);
        this.discardPendingSamples();
        if (this.host._debugBridge.paused) {
            this.host._debugReadPlanKey = null;
            this.host._debugBridge.refreshSnapshot();
        }
    }
    nativeVariableSession() {
        const session = this.host.debugLaunch?.managedServer || this.session;
        return session?.options?.samplingBackend === "probe-rs" ? session : null;
    }
    nativeElfMatches() {
        return nativeElfMatches(this.nativeVariableSession(), this.host._elfService?.cache?.elf);
    }
    // A new debug server reports rejected and over-budget runtime reads afresh.
    resetRuntimeNotices() {
        this._runtimeDeniedKey = "";
        this._runtimeOverBudgetKey = "";
    }
    runtimeRamPlan(items, strict = false) {
        const cache = this._runtimeRamSections(this.host.readElfSymbols());
        const result = filterRuntimeRamPlan(items, cache.sections, cache.regions);
        if (strict && result.denied.length) {
            throw Object.assign(new Error("Runtime watch root is outside verified ELF storage"), {
                code: "LIVE_ADDRESS_NOT_RAM",
                details: {
                    variables: result.denied.map((item) => ({
                        name: item.name,
                        address: `0x${(Number(item.address) >>> 0).toString(16).toUpperCase()}`,
                        size: item.size
                    }))
                }
            });
        }
        // Explicit reads and writes must fit as a whole; continuous sampling drops only the items
        // that exceed the per-cycle budget so the rest keep running.
        if (strict) {
            validateManagedReadPlan(result.allowed);
            return { ...result, overBudget: [] };
        }
        const { allowed, overBudget } = partitionManagedReadPlan(result.allowed);
        return { ...result, allowed, overBudget };
    }
    configureManagedRuntimeWatch() {
        const server = this.host.debugLaunch.managedServer;
        if (!server || server.capabilities?.runtimeRead === false) return [];
        assertNativeElf(server, this.host._elfService?.cache?.elf);
        const plan = this.runtimeRamPlan(this.activeReadPlan());
        const itemKey = (items) => items.map((item) => `${item.name}:${item.address}:${item.size}`).join("|");
        const deniedKey = itemKey(plan.denied);
        if (deniedKey && deniedKey !== this._runtimeDeniedKey) {
            this._runtimeDeniedKey = deniedKey;
            const t = Date.now();
            this.handleRawSamples(
                plan.denied.map((item) => ({ name: item.name, bytes: null, t })),
                t
            );
            this.host._postLive({
                type: "liveError",
                key: "live.runtimeAddressRejectedNames",
                params: { names: plan.denied.map((item) => this.host._variableDisplayName(item)).join(", ") }
            });
        } else if (!deniedKey) this._runtimeDeniedKey = "";
        // Re-mark rejected items on every configuration: a paused snapshot may have filled them meanwhile.
        if (plan.overBudget.length) {
            const t = Date.now();
            const message = `Runtime read exceeds the per-cycle budget (${MAX_DEBUG_READ_BYTES} bytes / ${MAX_DEBUG_READ_COMMANDS} commands)`;
            this.handleRawSamples(
                plan.overBudget.map((item) => ({
                    name: item.name,
                    bytes: null,
                    diagnostic: { code: "LIVE_READ_BUDGET_EXCEEDED", message },
                    t
                })),
                t
            );
        }
        const overBudgetKey = itemKey(plan.overBudget);
        if (overBudgetKey && overBudgetKey !== this._runtimeOverBudgetKey) {
            this._runtimeOverBudgetKey = overBudgetKey;
            this.host._postLive({
                type: "liveError",
                key: "live.runtimeBudgetExceededNames",
                params: { names: plan.overBudget.map((item) => this.host._variableDisplayName(item)).join(", ") }
            });
        } else if (!overBudgetKey) this._runtimeOverBudgetKey = "";
        if (!plan.allowed.length && plan.overBudget.length)
            throw Object.assign(new Error("Every watched item exceeds the runtime read budget"), {
                code: "LIVE_READ_BUDGET_EXCEEDED"
            });
        this.applySamplingPlan(server, plan.allowed);
        return plan.allowed;
    }
    chartConsumers() {
        if ((!this.intent && !this._drainingSession) || !this.agentChart) return this.host._livePanels.values();
        const entries = [...this.host._livePanels.values()];
        if (!entries.some((entry) => entry.watchKey === this.agentChart.watchKey)) entries.push(this.agentChart);
        return entries;
    }
    // Chart and sidebar keep separate watch lists, and a variable may use a different watch type on each side. The read
    // plan deduplicates by variable name using the wider width, so one read serves every consumer. Composites
    // (structs/arrays) expand into leaf reads merged over the variable's whole address range.
    activeReadPlan() {
        if (!this.nativeElfMatches()) return [];
        const lists = [];
        const expansions = [];
        for (const entry of this.chartConsumers()) {
            lists.push(this.host._scalarWatchList(entry.watchKey));
            expansions.push(this.panelRuntimeExpansions(entry.watchKey));
        }
        // Sidebar trees are read only while open, whatever the chart's pointer setting; write cards read
        // runtime objects whole.
        lists.push(this.sidebarSampledList());
        expansions.push(this.host._runtimeExpansions(CACHE_KEYS.sidebarWatchList));
        // Write list variables are sampled too so write cards show current values; the stored list is not rewritten,
        // which would lose UI fields such as min/max
        try {
            const writeItems = this.host._context.workspaceState.get(CACHE_KEYS.sidebarWriteList) || [];
            lists.push(
                validation.normalizeWatchList(writeItems, this.host.readElfSymbols().symbols, {
                    allowDynamicLeaf: true
                })
            );
        } catch (e) {
            /* Ignore the write list when the ELF is unavailable */
        }
        const plan = buildActiveReadPlan(lists, elfSymbols, expansions);
        return this.runtimeReadRanges(plan);
    }
    // The sidebar watch list without the trees it keeps closed and the entries drawn inside them.
    sidebarSampledList() {
        const key = CACHE_KEYS.sidebarWatchList;
        return openWatchItems(this.host._scalarWatchList(key), this.host._runtimeExpansions(key));
    }
    // Every watched sidebar variable is in a closed tree, so opening one is what sampling waits for.
    treesClosed() {
        return this.host._scalarWatchList(CACHE_KEYS.sidebarWatchList).length > 0 && !this.sidebarSampledList().length;
    }
    async runtimeExpansionsChanged(watchKey) {
        const sidebar = watchKey === CACHE_KEYS.sidebarWatchList;
        if (sidebar) this.invalidateConsumerTypes();
        if (sidebar || this.pointerExpandedOnly) await this.refreshSamplingPlan();
    }
    runtimeReadRanges(plan, result) {
        if (!plan.some((item) => item.runtimeLayout)) return plan;
        const cache = this._runtimeRamSections(result ?? this.host.readElfSymbols());
        return plan.map((item) =>
            item.runtimeLayout
                ? { ...item, runtimeRanges: cache.readRanges, runtimeWriteRanges: cache.writeRanges }
                : item
        );
    }
    _runtimeRamSections(elfResult) {
        if (!this._runtimeRamCache || this._runtimeRamCache.sha256 !== elfResult.elf.sha256) {
            const memory = elfResult.memory || {};
            const sections = Array.isArray(memory.sections) ? memory.sections : [];
            const regions = Array.isArray(memory.runtimeRegions) ? memory.runtimeRegions : [];
            this._runtimeRamCache = {
                sha256: elfResult.elf.sha256,
                sections,
                regions,
                readRanges: runtimePointerRanges(sections, regions),
                writeRanges: runtimeWritableRanges(memory)
            };
        }
        return this._runtimeRamCache;
    }
    applySamplingPlan(session, active) {
        assertNativeElf(session, this.host._elfService?.cache?.elf);
        let ramSectionRanges = [];
        let readSectionRanges;
        try {
            const sections = this.host.readElfSymbols().memory?.sections;
            ramSectionRanges = writableRamSectionRanges(sections);
            if (session !== this.host.debugLaunch?.managedServer && session.options?.samplingBackend === "probe-rs")
                readSectionRanges = runtimePointerRanges(sections);
        } catch {
            /* Without an ELF only overlapping or adjacent reads are merged. */
        }
        if (typeof session.setSamplingPlan !== "function") {
            session.setWatch(active, ramSectionRanges);
            return;
        }
        const { graphs, sidebar } = this.consumerTypes();
        const graphNames = new Set([...graphs.values()].flatMap((map) => [...map.keys()]));
        const graphItems = active.filter((item) => graphNames.has(item.name) || graphNames.has(item.parentName));
        const sidebarItems = active.filter((item) => sidebar.has(item.name) || sidebar.has(item.parentName));
        if (typeof session.setSamplingPlan === "function")
            session.setSamplingPlan({
                graphItems,
                sidebarItems,
                ramSectionRanges,
                ...(readSectionRanges ? { readSectionRanges } : {}),
                graphIntervalMs: this.intervalMs,
                unlimited: this.unlimitedEnabled(),
                preserveSidebarFrames: this.hasDynamicWriteCards()
            });
        else session.setWatch(active, ramSectionRanges);
    }
    // Each consumer's watch type per variable, so the same raw bytes are decoded and pushed per type.
    consumerTypes() {
        const build = (list, includeAddress = false) => {
            const m = new Map();
            for (const item of list) {
                if (item?.name)
                    m.set(
                        item.name,
                        includeAddress ||
                            Number.isInteger(item.bitSize) ||
                            item.enumInfo ||
                            item.isPointer ||
                            item.runtimeSeparateRead
                            ? item
                            : item.type
                    );
            }
            return m;
        };
        const sidebar = build(this.sidebarSampledList(), true);
        // Write list variables are decoded with their own watch type and pushed to the sidebar; for the same name the
        // watch list type wins
        for (const item of this.host._context.workspaceState.get(CACHE_KEYS.sidebarWriteList) || []) {
            if (item?.name && item.type && !sidebar.has(item.name)) {
                const symbols = this.host.readElfSymbols().symbols;
                const symbol =
                    symbols.find((entry) => entry.name === item.name) ||
                    validation.normalizeWatchList([item], symbols)[0];
                const enumInfo = symbol?.watchType === item.type ? symbol.enumInfo : null;
                sidebar.set(
                    item.name,
                    Number.isInteger(item.bitSize) || enumInfo || symbol?.isPointer
                        ? {
                              ...item,
                              ...(enumInfo ? { enumInfo } : {}),
                              ...(symbol?.isPointer
                                  ? {
                                        isPointer: true,
                                        pointerTarget: symbol.pointerTarget,
                                        ...(symbol.memberRole ? { memberRole: symbol.memberRole } : {})
                                    }
                                  : {})
                          }
                        : item.type
                );
            }
        }
        const graphs = new Map();
        for (const entry of this.chartConsumers())
            graphs.set(entry.watchKey, build(this.host._scalarWatchList(entry.watchKey)));
        return { graphs, sidebar };
    }
    cachedConsumerTypes() {
        if (!this._consumerTypesCache) this._consumerTypesCache = this.consumerTypes();
        return this._consumerTypesCache;
    }
    invalidateConsumerTypes() {
        this._consumerTypesCache = null;
        this._compositeMapsCache = null;
    }
    // Runtime-only composites (an expanded pointee has a type graph, not a static layout) belong here
    // too, so a failed read reaches their tree as an error rather than becoming a scalar sample.
    compositeMap(key) {
        const list = this.host._scalarWatchList(key);
        const cache = (this._compositeMapsCache ||= new Map());
        const cached = cache.get(key);
        if (cached?.list === list) return cached.map;
        const map = new Map();
        for (const item of list) {
            if (item.isComposite && (item.compositeLayout || item.runtimeLayout))
                map.set(item.name, { ...item, layout: item.compositeLayout || null });
        }
        cache.set(key, { list, map });
        return map;
    }
    async refreshSamplingPlan() {
        if (this.closing || this.exitUnconfirmed) return;
        this._refreshPointerPeripherals();
        if (!this.nativeElfMatches()) {
            this.nativeVariableSession()?.setSamplingEnabled(false);
            this.host._postConsumerStatuses(this.status());
            return;
        }
        const active = this.activeReadPlan();
        // A changed plan (watch list, opened paths) gives runtime trees a new shape; keep no old ones.
        const holdKey = active
            .filter((item) => item.runtimeLayout)
            .map((item) => `${item.name}:${item.address}:${item.size}:${item.runtimeExpanded?.join(",") ?? "*"}`)
            .sort()
            .join("|");
        if (holdKey !== this._runtimeHoldKey) {
            this._runtimeHoldKey = holdKey;
            this.host._runtimeSampleHold?.reset();
        }
        for (const entry of this.chartConsumers()) this.host._historyFeed.configure(entry);
        if (this.host._debugBridge.hasSession) {
            const planKey = debugReadPlanKey(active);
            this.host._samplingCoordinator.setDebugIntent(this.host._debugBridge, this.intent);
            if (
                this.host.debugLaunch.managedServer &&
                this.host.debugLaunch.managedServer.capabilities?.runtimeRead !== false &&
                this.host.debugLaunch.managedSessionId &&
                !this.host._debugBridge.paused
            ) {
                const server = this.host.debugLaunch.managedServer;
                const native = server.options?.samplingBackend === "probe-rs";
                try {
                    const allowed = this.configureManagedRuntimeWatch();
                    const enabled = this.host._samplingCoordinator.setRuntimeEnabled(
                        this.host.debugLaunch.managedServer,
                        this.intent && allowed.length > 0,
                        this.host._debugBridge
                    );
                    this.host._postConsumerStatuses({
                        mode: enabled
                            ? "debug-running-sampling"
                            : allowed.length
                              ? "debug-running-degraded"
                              : "debug-running-waiting",
                        key: enabled
                            ? "live.debugRuntimeSampling"
                            : allowed.length
                              ? native
                                  ? "live.nativeSamplingDegraded"
                                  : "live.debugTclDegraded"
                              : "live.needVar",
                        source: this.host.debugLaunch.managedServer.options?.backendId || "openocd",
                        canRead: enabled,
                        canWrite: enabled && server.capabilities?.write !== false,
                        snapshotReady: enabled,
                        intentEnabled: this.intent,
                        running: this.intent
                    });
                } catch (error) {
                    this.host.debugLaunch.managedServer.setSamplingEnabled(false);
                    this.host._postConsumerStatuses(
                        {
                            mode: "debug-running-degraded",
                            key:
                                error.code === "LIVE_READ_BUDGET_EXCEEDED"
                                    ? "live.runtimeBudgetExceeded"
                                    : "live.runtimeAddressRejected",
                            source: this.host.debugLaunch.managedServer.options?.backendId || "openocd",
                            canRead: false,
                            canWrite: false,
                            snapshotReady: false,
                            message: error.message
                        },
                        true
                    );
                }
                this.host._debugReadPlanKey = planKey;
                return;
            }
            if (planKey !== this.host._debugReadPlanKey) {
                this.host._debugReadPlanKey = planKey;
                this.host._debugBridge.refreshSnapshot();
            }
            if (!active.length && this.intent)
                this.host._postConsumerStatuses(this.host._debugBridge.status({ key: "live.needVar" }));
            return;
        }
        if (this.session) {
            const waiting = !active.length && this.treesClosed();
            if (active.length && (!canKeepXrDapSession(this, active) || canUpgradeToXrDapSession(this, active))) {
                await this.stop({ preserveIntent: true });
                if (this.intent) return this.start(active, this.intervalMs, "refresh");
                return;
            }
            if (active.length || waiting) {
                const router = this.host._backendRouter;
                if (
                    router &&
                    active.length &&
                    (this.host._rtt?.switchingSamplingHost ||
                        !router.canKeepSamplingSession(this.session, { host: this.host }, active) ||
                        router.shouldUpgradeSamplingSession(this.session, { host: this.host }, active))
                ) {
                    const stopped = this.stop({ preserveIntent: true });
                    if (stopped) await stopped;
                    if (this.intent) await this.start(undefined, this.intervalMs, "refresh");
                    return;
                }
                // Closing the last tree keeps the connection, so opening one again need not reconnect.
                this.applySamplingPlan(this.session, active);
                const resumed =
                    this.intent &&
                    this.session.options?.samplingBackend === "probe-rs" &&
                    !this.session.samplingEnabled &&
                    !this.session.stopped &&
                    this.session.setSamplingEnabled(true);
                if (waiting) this.host._postConsumerStatuses({ key: "live.needVar" });
                else if (resumed || this._treesClosedSession === this.session)
                    this.host._postConsumerStatuses({ key: "sb.sampling" });
                this._treesClosedSession = waiting ? this.session : null;
            } else {
                this.stop({ preserveIntent: true });
                this.host._postConsumerStatuses({ key: "live.needVar" });
            }
            return;
        }
        if (this.host._externalDebug?.held) return;
        if (
            this.intent &&
            active.length &&
            !this.host._downloadRunning &&
            !this.host.debugLaunch.starting &&
            !this.host.debugLaunch.commandPending
        )
            await this.start(undefined, this.intervalMs, "refresh");
        else if (this.intent && !active.length) this.host._postConsumerStatuses({ key: "live.needVar" });
    }
    get running() {
        return this.host._probeCoordinator?.isActive("liveWatch") ?? false;
    }
    // A session runs, starts or stops.
    get inUse() {
        return this.running || Boolean(this.session || this._startPromise || this.stopPromise);
    }
    get starting() {
        return this.host._probeCoordinator?.isActive("liveStart") ?? false;
    }
    pointerState() {
        return { type: "pointerSampling", expandedOnly: this.pointerExpandedOnly === true };
    }
    async setPointerExpandedOnly(enabled) {
        if (typeof enabled !== "boolean")
            throw Object.assign(new Error("Pointer sampling mode must be a boolean"), { code: "INVALID_PARAMS" });
        if (enabled === this.pointerExpandedOnly) return;
        this.pointerExpandedOnly = enabled;
        await this.host._context.workspaceState.update(POINTER_EXPANDED_ONLY_STATE_KEY, enabled);
        const state = this.pointerState();
        for (const entry of this.host._livePanels.values()) entry.post(state);
        await this.refreshSamplingPlan();
    }
    // Opened runtime paths of a chart's watch list while only expanded parts are sampled, else null.
    panelRuntimeExpansions(watchKey) {
        return this.pointerExpandedOnly === true ? this.host._runtimeExpansions(watchKey) : null;
    }
    unlimitedEnabled() {
        return this._unlimitedRequested === true;
    }
    unlimitedState() {
        return { type: "liveUnlimited", enabled: this.unlimitedEnabled() };
    }
    settings() {
        const { type, ...clock } = this.samplingSpeedState();
        return {
            frequencyHz: this.frequencyHz,
            unlimited: this.unlimitedEnabled(),
            pointerExpandedOnly: this.pointerState().expandedOnly,
            clock
        };
    }
    _samplingLimits() {
        const primary = this.host?._backendRouter?.activeBackend?.().id || "openocd";
        if (
            this.session?.options?.backend === "xrdap" ||
            (primary === "openocd" && !this.host?._debugBridge?.hasSession && hasConnectedXrDapProbe(this))
        )
            return XRDAP_SAMPLING_LIMITS;
        return this.host?._backendRouter?.samplingLimits?.() || DEFAULT_SAMPLING_LIMITS;
    }
    async configure(params) {
        const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_PARAMS" });
        if (!params || typeof params !== "object" || Array.isArray(params)) throw invalid("Expected sampling settings");
        const keys = Object.keys(params);
        if (
            !keys.length ||
            keys.some((key) => !["frequencyHz", "unlimited", "pointerExpandedOnly", "clock"].includes(key))
        )
            throw invalid("Provide at least one supported sampling setting");
        const { frequencyHz, unlimited, pointerExpandedOnly, clock } = params;
        if (frequencyHz !== undefined) assertSamplingFrequency(frequencyHz, this._samplingLimits());
        if ([unlimited, pointerExpandedOnly].some((value) => value !== undefined && typeof value !== "boolean"))
            throw invalid("unlimited and pointerExpandedOnly must be booleans");
        if (clock !== undefined) {
            if (
                !clock ||
                typeof clock !== "object" ||
                Array.isArray(clock) ||
                Object.keys(clock).some((key) => !["adaptive", "speedKhz"].includes(key)) ||
                (clock.adaptive === true && clock.speedKhz !== undefined)
            )
                throw invalid("Clock takes adaptive and an optional manual speedKhz");
            await this.setSamplingSpeed(clock);
        }
        if (frequencyHz !== undefined) await this.saveFrequency(frequencyHz);
        if (unlimited !== undefined) await this.setUnlimited(unlimited);
        if (pointerExpandedOnly !== undefined) await this.setPointerExpandedOnly(pointerExpandedOnly);
        return this.settings();
    }
    _isSamplingSpeedLocked() {
        return Boolean(
            this.intent || this.inUse || this.closing || this.exitUnconfirmed || this.host?._agentOps?.readRunning
        );
    }
    captureAdaptiveSpeed(source) {
        const stats = typeof source?.stats === "function" ? source.stats() : source;
        const adaptive = stats?.adaptiveSpeed;
        if (
            adaptive &&
            ["tuned", "unchanged", "fallback"].includes(adaptive.state) &&
            Number.isFinite(adaptive.effectiveKhz) &&
            adaptive.effectiveKhz > 0
        ) {
            this.lastAdaptiveSpeedKhz = adaptive.effectiveKhz;
        }
    }
    clearAdaptiveSpeedMemory() {
        this.lastAdaptiveSpeedKhz = null;
        this._savedSamplingSpeedKhz = null;
    }
    shouldClearAdaptiveSpeedOnConfigChange(samplingSpeedOnly = false) {
        if (!samplingSpeedOnly) return true;
        if (this.savingSamplingSpeed) return false;
        if (this._savedSamplingSpeedKhz !== null && this._savedSamplingSpeedKhz !== undefined) {
            const cfg = this._vscode?.workspace?.getConfiguration?.("emberprobe");
            let current = 0;
            try {
                current = normalizeAdapterSpeed(cfg?.get?.("samplingAdapterSpeedKhz", 0) ?? 0);
            } catch {
                current = 0;
            }
            const expected = this._savedSamplingSpeedKhz;
            this._savedSamplingSpeedKhz = null;
            if (current === expected) return false;
        }
        return true;
    }
    samplingSpeedState() {
        const cfg = this._vscode?.workspace?.getConfiguration?.("emberprobe");
        let samplingAdapterSpeedKhz = 0;
        let adapterSpeedKhz = 0;
        try {
            samplingAdapterSpeedKhz = normalizeAdapterSpeed(cfg?.get?.("samplingAdapterSpeedKhz", 0) ?? 0);
        } catch {
            samplingAdapterSpeedKhz = 0;
        }
        try {
            adapterSpeedKhz = normalizeAdapterSpeed(cfg?.get?.("adapterSpeedKhz", 0) ?? 0);
        } catch {
            adapterSpeedKhz = 0;
        }
        const session = this.session && !this.host?._debugBridge?.hasSession ? this.session : null;
        const fixedClock = false;
        const adaptive = samplingAdapterSpeedKhz === 0;
        const stats = typeof session?.stats === "function" ? session.stats() : null;
        const adaptiveStats = stats?.adaptiveSpeed || null;
        if (adaptive) this.captureAdaptiveSpeed(stats);
        const reportedKhz = stats?.adapterSpeedKhz || stats?.linkSpeedKhz;
        const effectiveKhz = reportedKhz > 0 ? reportedKhz : null;
        const adaptiveEffectiveKhz = adaptive
            ? adapterSpeedKhz > 0
                ? adapterSpeedKhz
                : adaptiveStats &&
                    ["tuned", "unchanged", "fallback"].includes(adaptiveStats.state) &&
                    adaptiveStats.effectiveKhz > 0
                  ? adaptiveStats.effectiveKhz
                  : this.lastAdaptiveSpeedKhz
            : null;
        const limits = this.host?._backendRouter ? this._samplingLimits() : null;
        return {
            type: "samplingSpeedConfig",
            adaptive,
            fixedClock,
            samplingAdapterSpeedKhz,
            adapterSpeedKhz,
            effectiveKhz,
            adaptiveEffectiveKhz,
            adaptiveState: adaptiveStats?.state ?? null,
            adaptiveReason: adaptiveStats?.reason ?? null,
            manualSpeedKhz: this.lastManualSpeedKhz,
            locked: this._isSamplingSpeedLocked(),
            ...(limits ? { limits } : {})
        };
    }
    broadcastSamplingSpeedState() {
        const state = this.samplingSpeedState();
        for (const entry of this.host?._livePanels?.values?.() || []) {
            if (typeof entry?.post === "function") entry.post(state);
        }
        return state;
    }
    async setSamplingSpeed(params = {}) {
        if (!params || typeof params.adaptive !== "boolean")
            throw Object.assign(new Error("Sampling clock mode must include boolean adaptive"), {
                code: "INVALID_PARAMS"
            });
        if (this._isSamplingSpeedLocked())
            throw Object.assign(new Error(this.host._t("lw.samplingClockLocked")), {
                code: "PROBE_CONFIGURATION_BUSY",
                i18nKey: "lw.samplingClockLocked"
            });
        const limits = this._samplingLimits();
        const adaptive = params.adaptive;
        let targetKhz = 0;
        if (!adaptive) {
            if (params.speedKhz !== undefined) {
                if (!isValidManualSamplingSpeedKhz(params.speedKhz, limits))
                    throw Object.assign(
                        new Error(
                            `Sampling clock must be ${limits.minClockKhz} to ${limits.maxClockKhz} kHz in ${limits.clockStepKhz} kHz steps`
                        ),
                        { code: "INVALID_PARAMS" }
                    );
                targetKhz = params.speedKhz;
            } else {
                targetKhz = clampManualSamplingSpeedKhz(
                    this.lastAdaptiveSpeedKhz ?? this.lastManualSpeedKhz,
                    2000,
                    limits
                );
            }
            this.lastManualSpeedKhz = targetKhz;
            await this.host._context.workspaceState.update(MANUAL_SAMPLING_SPEED_STATE_KEY, targetKhz);
        }
        this._savedSamplingSpeedKhz = targetKhz;
        this.savingSamplingSpeed = true;
        try {
            await this._vscode.workspace
                .getConfiguration("emberprobe")
                .update("samplingAdapterSpeedKhz", targetKhz, this._vscode.ConfigurationTarget.Workspace);
        } finally {
            this.savingSamplingSpeed = false;
        }
        return this.broadcastSamplingSpeedState();
    }
    async setUnlimited(enabled) {
        if (typeof enabled !== "boolean")
            throw Object.assign(new Error("Unlimited sampling state must be a boolean"), { code: "INVALID_PARAMS" });
        this._unlimitedRequested = enabled;
        const change = this._unlimitedChanged();
        if (change) await change;
        await this.host._context.workspaceState.update(UNLIMITED_SAMPLING_STATE_KEY, enabled);
        return this.unlimitedEnabled();
    }
    _unlimitedChanged() {
        // Standalone sampling honours the flag; debug sessions keep their adaptive budget.
        let change;
        if (this.session && !this.host._debugBridge.hasSession) {
            const active = this.activeReadPlan();
            if (active.length) {
                if (!canKeepXrDapSession(this, active) || canUpgradeToXrDapSession(this, active))
                    change = this.refreshSamplingPlan();
                else this.applySamplingPlan(this.session, active);
            }
        }
        const state = this.unlimitedState();
        for (const entry of this.host._livePanels.values()) entry.post(state);
        return change;
    }
    setIntervalMs(intervalMs, frequencyHz) {
        const limits = this._samplingLimits();
        const value = clampSamplingIntervalMs(
            intervalMs,
            intervalMsFromHz(this.frequencyHz, limits.maxFrequencyHz, limits.minFrequencyHz),
            limits.minIntervalMs,
            limits.maxIntervalMs
        );
        this.frequencyHz =
            frequencyHz === undefined
                ? value === this.intervalMs
                    ? this.frequencyHz
                    : frequencyHzFromInterval(value, limits.maxFrequencyHz, limits.minFrequencyHz)
                : normalizeFrequencyHz(frequencyHz, DEFAULT_FREQUENCY_HZ, limits.maxFrequencyHz, limits.minFrequencyHz);
        this.intervalMs = value;
        if (this.session && !this.closing) this.session.setIntervalMs(value);
        this.host.debugLaunch.managedServer?.setIntervalMs?.(value);
        this.host._postLive({ type: "liveFrequency", frequencyHz: this.frequencyHz, intervalMs: value });
        return value;
    }
    async saveFrequency(frequencyHz) {
        const limits = this._samplingLimits();
        assertSamplingFrequency(frequencyHz, limits);
        const value = normalizeFrequencyHz(
            frequencyHz,
            DEFAULT_FREQUENCY_HZ,
            limits.maxFrequencyHz,
            limits.minFrequencyHz
        );
        this.setIntervalMs(intervalMsFromHz(value, limits.maxFrequencyHz, limits.minFrequencyHz), value);
        if (value <= MAX_FREQUENCY_HZ) {
            this.savingFrequency = true;
            try {
                await this._vscode.workspace
                    .getConfiguration("emberprobe")
                    .update("sampleFrequencyHz", value, this._vscode.ConfigurationTarget.Workspace);
            } finally {
                this.savingFrequency = false;
            }
        }
        return value;
    }
    _postWebviewBatch(entry, scalarSamples, compositeSamples, t) {
        if (!entry.ready) return;
        entry._pendingScalars = latestByName(entry._pendingScalars, scalarSamples);
        entry._pendingComposites = latestByName(entry._pendingComposites, compositeSamples);
        if (!entry._batchTimer)
            entry._batchTimer = setTimeout(() => {
                entry._batchTimer = null;
                const scalars = entry._pendingScalars,
                    composites = entry._pendingComposites;
                entry._pendingScalars = [];
                entry._pendingComposites = [];
                const status = this.status();
                if (scalars.length)
                    entry.post({
                        type: "chartValues",
                        samples: scalars,
                        t,
                        actualHz: status.actualHz,
                        bytesPerSecond: status.bytesPerSecond,
                        unlimitedActive: status.unlimitedActive,
                        limitedBy: status.limitedBy,
                        adapterSpeedKhz: status.adapterSpeedKhz,
                        adaptiveSpeed: status.adaptiveSpeed,
                        ...(status.activeBackend ? { activeBackend: status.activeBackend } : {}),
                        ...(status.telemetryMetrics ? { telemetryMetrics: status.telemetryMetrics } : {}),
                        archive: this.host._samplingArchiveBudget(),
                        ...(status.xrdapAvailable ? { xrdapAvailable: true } : {}),
                        ...(status.backend === "xrdap"
                            ? {
                                  backend: status.backend,
                                  targetIntervalMs: status.targetIntervalMs,
                                  xrdapDroppedFrames: status.xrdapDroppedFrames,
                                  xrdapSkippedTicks: status.xrdapSkippedTicks,
                                  xrdapFailedValues: status.xrdapFailedValues,
                                  xrdapBacklogBytes: status.xrdapBacklogBytes,
                                  xrdapRingBytes: status.xrdapRingBytes
                              }
                            : {})
                    });
                if (composites.length)
                    entry.post({
                        type: "liveCompositeSample",
                        samples: composites,
                        t,
                        actualHz: status.actualHz,
                        bytesPerSecond: status.bytesPerSecond
                    });
            }, 50);
    }
    _postSidebarBatch(scalarSamples, compositeSamples, t) {
        const view = this.host._webviewView?.webview;
        if (!view) return;
        if (this.host._chartHistory && Date.now() - (this.host._sidebarStatsTime || 0) >= 1000) {
            this.host._sidebarStatsTime = Date.now();
            const status = this.status();
            view.postMessage({
                type: "liveStatus",
                ...status,
                writeContext: this.host._writes?.sidebarWriteContext?.()?.id ?? null,
                frequencyHz: 20,
                actualHz: status.consumers?.sidebarHz ?? status.actualHz
            });
        }
        const frame = { t, scalars: scalarSamples, composites: compositeSamples };
        const interval = this.intervalMs ?? 100;
        if (interval >= 30 || !this.running) {
            this.flushSidebarSamples();
            view.postMessage({ type: "sidebarSampleBatch", frames: [frame] });
            return;
        }
        if (
            !this.hasDynamicWriteCards() &&
            !compositeSamples?.length &&
            this._sidebarFrames.length === 1 &&
            !this._sidebarFrames[0].composites.length
        ) {
            this._sidebarFrames[0] = {
                t,
                scalars: latestByName(this._sidebarFrames[0].scalars, scalarSamples),
                composites: []
            };
        } else {
            this._sidebarFrames.push(frame);
        }
        if (!this._sidebarTimer) this._sidebarTimer = this.clock.schedule(() => this.flushSidebarSamples(), 25);
    }
    flushSidebarSamples(discard = false) {
        if (this._sidebarTimer) this.clock.cancel(this._sidebarTimer);
        this._sidebarTimer = null;
        const frames = this._sidebarFrames;
        this._sidebarFrames = [];
        if (!discard && frames.length)
            this.host._webviewView?.webview.postMessage({ type: "sidebarSampleBatch", frames });
    }
    discardPendingSamples() {
        for (const entry of this.host._livePanels?.values() || []) {
            entry._pendingScalars = [];
            entry._pendingComposites = [];
        }
        this.flushSidebarSamples(true);
    }
    syncSidebarSamples(post) {
        const scalars = [];
        const composites = [];
        for (const sample of this.host._latestSidebarSamples?.values() || []) {
            (sample.tree ? composites : scalars).push(sample);
        }
        if (scalars.length || composites.length)
            post({ type: "sidebarSampleBatch", frames: [{ scalars, composites }] });
    }
    hasDynamicWriteCards() {
        const items = this.host._context?.workspaceState.get(CACHE_KEYS.sidebarWriteList);
        return Array.isArray(items) && items.some((item) => item?.fromWatch === true && item.writeBinding);
    }
    _flushPendingWebviewSamples() {
        if (this.host._livePanels) {
            for (const entry of this.host._livePanels.values()) {
                if (entry._batchTimer) {
                    clearTimeout(entry._batchTimer);
                    entry._batchTimer = null;
                }
                if (entry._pendingScalars?.length) {
                    const scalars = entry._pendingScalars;
                    entry._pendingScalars = [];
                    entry.post({
                        type: "chartValues",
                        samples: scalars,
                        t: Date.now()
                    });
                }
                if (entry._pendingComposites?.length) {
                    const composites = entry._pendingComposites;
                    entry._pendingComposites = [];
                    entry.post({ type: "liveCompositeSample", samples: composites, t: Date.now() });
                }
            }
        }
        this.flushSidebarSamples();
    }
    handleRawSampleFrames(frames, consumers) {
        if (
            this.session?.options?.backend === "xrdap" ||
            this.session?.options?.backendId === "near-dap" ||
            this.session?.capabilities?.batchedFrames === true
        ) {
            deliverRawSampleFrames(this, frames, consumers);
            return;
        }
        if (!Array.isArray(frames) || !frames.length) return;
        for (const frame of frames) {
            if (!frame || !Array.isArray(frame.samples)) continue;
            this.handleRawSamples(frame.samples, frame.t ?? Date.now(), consumers);
        }
    }
    handleRawSamples(samples, t, consumers) {
        if (!this.nativeElfMatches()) return;
        // Every source (managed sampling, worker, paused DAP reads) passes the same hold, so a runtime
        // object keeps its last consistent tree through transient misses (see runtimeSampleHold.js).
        samples = (this.host._runtimeSampleHold ||= new RuntimeSampleHold()).apply(samples, t);
        const types = this.cachedConsumerTypes();
        const graphNames = consumers && new Set(consumers.graphNames);
        const sidebarNames = consumers && new Set(consumers.sidebarNames);
        const graphSamples = graphNames ? samples.filter((sample) => graphNames.has(sample.name)) : samples;
        for (const entry of this.chartConsumers()) {
            if (
                !entry.historySignature ||
                (entry.archiveOnly && entry.historyScope !== this.host._debugSamplingScope(entry.watchKey))
            )
                this.host._historyFeed.configure(entry, t);
            const currentSamples =
                entry.historyClearedAt === undefined
                    ? graphSamples
                    : graphSamples.filter((sample) => (sample.t ?? t) > entry.historyClearedAt);
            const decoded = this.host._liveWatchService.decodeConsumerSamples(
                currentSamples,
                t,
                types.graphs.get(entry.watchKey),
                this.compositeMap(entry.watchKey),
                entry.latestSamples
            );
            if (entry.ready && (decoded.scalarSamples.length || decoded.compositeSamples.length)) {
                this._postWebviewBatch(entry, decoded.scalarSamples, decoded.compositeSamples, t);
            }
            // Scalars of runtime trees become silent channels as they appear, like static composite members.
            const runtimeLeaves = decoded.compositeSamples.length
                ? collectRuntimeHistoryLeaves(
                      decoded.compositeSamples,
                      this.host._scalarWatchList(entry.watchKey),
                      this.panelRuntimeExpansions(entry.watchKey),
                      (entry.runtimeHistoryLeaves ||= new Map())
                  )
                : { samples: [], added: false };
            if (runtimeLeaves.added) this.host._historyFeed.configure(entry, t);
            // Keep every panel's decoding and type changes separate in exported history.
            const recorded = entry.historyItems
                ? this.host._liveWatchService.decodeHistorySamples(
                      currentSamples,
                      t,
                      entry.historyItems,
                      runtimeLeaves.samples.concat(decoded.scalarSamples)
                  )
                : decoded.scalarSamples;
            const graphTypes =
                entry.historyTypes ||
                new Map(
                    entry.historyItems
                        ? entry.historyItems.map((item) => [item.name, item.type])
                        : types.graphs.get(entry.watchKey)
                );
            const archiveNames = entry.archiveNames;
            if (recorded.length && this.host._chartHistory && !entry.archiveOnly)
                this.host._historyFeed.queueAppend(entry, recorded, t);
            this.host._samplingArchive.append(
                recorded.map((sample) => {
                    let archiveName = archiveNames?.get(sample.name);
                    if (!archiveName) {
                        const spec = graphTypes.get(sample.name);
                        const type = typeof spec === "string" ? spec : spec.type;
                        archiveName = `${sample.name} [${type}]`;
                    }
                    const historyIdentity = entry.historyIdentities?.get(sample.name);
                    return {
                        ...sample,
                        name: archiveName,
                        ...(historyIdentity ? { historyIdentity } : {})
                    };
                }),
                t,
                this.host._debugSamplingScope(entry.watchKey)
            );
        }
        const sidebar = this.host._liveWatchService.decodeConsumerSamples(
            sidebarNames ? samples.filter((sample) => sidebarNames.has(sample.name)) : samples,
            t,
            types.sidebar,
            this.compositeMap(CACHE_KEYS.sidebarWatchList),
            this.host._latestSidebarSamples,
            this.host._writes?.sidebarWriteContext?.()?.id ?? null
        );
        if (sidebar.scalarSamples.length || sidebar.compositeSamples.length) {
            this._postSidebarBatch(sidebar.scalarSamples, sidebar.compositeSamples, t);
        }
    }
    // Flush points before marking a break caused by a dropped backlog or a restarted sampling connection.
    handleSampleGap(gap) {
        if (gap?.sidebar) {
            this.flushSidebarSamples();
            this.host._latestSidebarSamples?.clear();
            this.host._runtimeSampleHold?.reset();
            this.host._webviewView?.webview.postMessage({ type: "sidebarSampleBatch", frames: [{ gap: true }] });
        }
        if (gap?.chart === false) return;
        if (!this.host._chartHistory || this.host._chartHistory.failed) return;
        for (const entry of this.host._livePanels.values()) {
            if (!entry.historySignature || entry._historyRestoreTask) continue;
            this.host._historyFeed.flushAppend(entry);
            const scope = this.host._debugSamplingScope(entry.watchKey);
            this.host._chartHistory.request("markGap", [scope]).catch((error) => this.host._chartHistory.fail(error));
        }
    }
    setArchiveBackpressure(paused) {
        this.host._samplingCoordinator.setBackpressure(paused);
        const session = this.host.debugLaunch.managedServer || this.session;
        this.host._samplingCoordinator.setDeliveryHold(this.session);
        if (this.host.debugLaunch.managedServer)
            this.host._samplingCoordinator.setRuntimeEnabled(
                this.host.debugLaunch.managedServer,
                this.intent,
                this.host._debugBridge
            );
        session?.setPauseReason?.(paused ? "archive_backpressure" : null);
        this.host._samplingCoordinator.setDebugIntent(this.host._debugBridge, this.intent);
        // Only host-driven DAP sampling loses samples while paused; mark that hole with an empty row. Worker
        // sessions deliver their held backlog afterwards, which an empty row stamped now would precede.
        if (
            !paused &&
            !session &&
            this.intent &&
            this.host._debugBridge?.hasSession &&
            this.host._liveWatchService &&
            this.host._samplingArchive
        ) {
            const active = this.activeReadPlan ? this.activeReadPlan() : [];
            if (active.length) {
                const t = Date.now();
                this.handleRawSamples(
                    active.map((item) => ({ name: item.name, bytes: null, t })),
                    t
                );
            }
        }
        this.host._postConsumerStatuses(this.status());
    }
    status() {
        const standaloneBackendId =
            this.session?.options?.backendId ||
            this.session?.backendId ||
            this.host._backendRouter?.activeBackend?.().id ||
            "openocd";
        const status = this.host._samplingCoordinator.status({
            intent: this.intent,
            bridge: this.host._debugBridge,
            standaloneRunning: this.running,
            standaloneBackendId,
            managedServer: this.host.debugLaunch.managedServer,
            agentStatus: this.host._agentOps._samplingStatus
        });
        if (this.closing || this.exitUnconfirmed) {
            Object.assign(status, {
                running: false,
                canRead: false,
                canWrite: false,
                snapshotReady: false,
                mode: this.exitUnconfirmed ? "exit-unconfirmed" : "disconnecting",
                connectionState: this.exitUnconfirmed ? "exit-unconfirmed" : "closing"
            });
        }
        const session = this.host.debugLaunch.managedServer || this.session;
        const sessionBackend = session?.options?.backendId || session?.backendId;
        const customSession = sessionBackend && sessionBackend !== "openocd" && sessionBackend !== "xrdap";
        if (
            customSession &&
            !this.host._debugBridge?.paused &&
            (session.capabilities?.write === false || typeof session.writeAndVerify !== "function")
        )
            status.canWrite = false;
        if (session?.options?.settingsIdentity || (customSession && this.host._writes)) {
            try {
                if (!customSession) this.host._probeConnectionService.assertCurrent(session);
                status.connection = this.host.debugLaunch.managedGroup
                    ? this.host._debugBridge.activeSession
                        ? this.host._writes.sessionConnection(this.host._debugBridge)
                        : undefined
                    : customSession
                      ? this.host._writes.sessionConnection(session)
                      : writeConnectionIdentity(session.options);
            } catch (error) {
                status.canWrite = false;
                status.connectionStale = true;
                status.diagnostic = serializeError(error);
            }
        }
        const stats = typeof session?.stats === "function" ? session.stats() : null;
        status.recoveringSampling = stats?.recoveringSampling === true;
        status.samplingTimeoutRecoveries = stats?.samplingTimeoutRecoveries ?? 0;
        if (status.recoveringSampling)
            Object.assign(status, {
                canRead: false,
                canWrite: false,
                snapshotReady: false,
                key: stats.backend === "xrdap" ? "live.xrdapReadRecovering" : "live.samplingReconnecting"
            });
        if (status.source !== "dap" && session?.capabilities?.write === false)
            Object.assign(status, { canWrite: false, haltWrite: false });
        if (this.intent && !this.closing && !this.exitUnconfirmed && !this.nativeElfMatches())
            Object.assign(status, {
                key: "live.nativeElfMismatch",
                canRead: false,
                canWrite: false,
                snapshotReady: false
            });
        if (session?.options?.samplingBackend === "probe-rs" && status.source !== "dap") {
            status.source = "probe-rs";
            status.guardedWrite = session.capabilities?.guardedWrite === true;
        }
        status.intervalMs = this.intervalMs;
        status.frequencyHz = this.frequencyHz;
        status.effectiveIntervalMs = stats?.effectiveIntervalMs ?? this.intervalMs;
        status.actualHz = stats?.actualHz ?? 0;
        status.bytesPerSecond = stats?.bytesPerSecond ?? 0;
        status.consumers = stats?.consumers;
        status.sidebarTargetHz = 20;
        status.p95DurationMs = stats?.p95DurationMs ?? 0;
        if (Number.isFinite(stats?.linkSpeedKhz)) status.linkSpeedKhz = stats.linkSpeedKhz;
        status.missedDeadlines = stats?.missedDeadlines ?? 0;
        status.unlimited = stats?.unlimited ?? this.unlimitedEnabled();
        status.unlimitedActive = stats?.unlimitedActive === true;
        // DAP-driven debug sessions have no worker statistics but still ignore unlimited sampling.
        status.unlimitedSuppressedReason =
            stats?.unlimitedSuppressedReason ??
            (this.unlimitedEnabled() && this.host._debugBridge?.hasSession ? "debug" : null);
        status.limitedBy = stats?.limitedBy ?? null;
        status.hostHoldMs = stats?.hostHoldMs ?? 0;
        status.backlogBatches = stats?.backlogBatches ?? 0;
        status.backlogAgeMs = stats?.backlogAgeMs ?? 0;
        status.droppedBatches = stats?.droppedBatches ?? 0;
        status.adapterSpeedKhz = stats?.adapterSpeedKhz ?? null;
        status.adaptiveSpeed = stats?.adaptiveSpeed ?? null;
        const activeBackendId = session?.options?.backendId || session?.backendId || standaloneBackendId;
        if (this.host._backendRouter || activeBackendId === "xrdap" || hasConnectedXrDapProbe(this)) {
            const backend = this.host._backendRouter?.getBackend?.(activeBackendId);
            status.backendId = activeBackendId;
            status.activeBackend = {
                id: activeBackendId,
                label: backend?.displayName || (activeBackendId === "xrdap" ? "XR-DAP" : activeBackendId)
            };
            status.limits = this._samplingLimits();
        }
        if (Array.isArray(stats?.telemetryMetrics) && stats.telemetryMetrics.length) {
            status.telemetryMetrics = normalizeTelemetryMetrics(stats.telemetryMetrics);
        }
        if (stats?.backend === "near-dap" || session?.options?.backendId === "near-dap") {
            status.backend = "near-dap";
            status.canWrite = status.canWrite && stats?.canWrite === true;
            status.targetIntervalMs = stats?.targetIntervalMs ?? this.intervalMs;
            status.nearDapLink = stats?.nearDapLink ?? null;
            status.nearDapStreamStats = stats?.nearDapStreamStats ?? null;
        }
        if (hasConnectedXrDapProbe(this)) status.xrdapAvailable = true;
        if (stats?.backend === "xrdap" || session?.options?.backend === "xrdap") {
            status.backend = "xrdap";
            status.canWrite = status.canWrite && stats?.canWrite === true;
            status.targetIntervalMs = stats?.targetIntervalMs ?? this.intervalMs;
            status.xrdapFrameHz = stats?.xrdapFrameHz ?? 0;
            status.xrdapFailedReads = stats?.xrdapFailedReads ?? 0;
            status.xrdapReadRecovery = stats?.xrdapReadRecovery ?? null;
            status.xrdapClockFallback = stats?.xrdapClockFallback ?? null;
            status.xrdapDroppedFrames = stats?.xrdapDroppedFrames ?? 0;
            status.xrdapSkippedTicks = stats?.xrdapSkippedTicks ?? 0;
            status.xrdapFailedValues = stats?.xrdapFailedValues ?? 0;
            status.xrdapBacklogBytes = stats?.xrdapBacklogBytes ?? 0;
            status.xrdapRingBytes = stats?.xrdapRingBytes ?? 0;
        }
        if (!this.host._debugBridge?.hasSession && stats) this.captureAdaptiveSpeed(stats);
        // The event-loop monitor wakes the host periodically, so it runs only while sampling is requested.
        if (status.running) status.hostLoopDelayMs = (this._hostLoopDelay ||= new HostLoopDelay()).maxMs();
        else {
            this.dispose();
            status.hostLoopDelayMs = 0;
        }
        status.pauseReason =
            stats?.pauseReason ?? (this.host._samplingCoordinator.backpressured ? "archive_backpressure" : null);
        if (this.lastDisconnect) status.lastDisconnect = this.lastDisconnect;
        if (this.lastStartError) status.lastStartError = this.lastStartError;
        return withWriteAccessStatus(status);
    }
    // Stops the event-loop monitor; status() starts it again while sampling runs.
    dispose() {
        this._hostLoopDelay?.dispose();
        this._hostLoopDelay = null;
    }
    // Pointer cells name peripheral registers from the bound SVD. Loading is read-only,
    // shares the peripheral service cache and runs once per SVD binding.
    // A changed SVD binding renames peripheral pointer targets on the next plan refresh.
    peripheralsChanged() {
        this._pointerPeripheralsRequested = false;
        if (this.intent) this._refreshPointerPeripherals();
    }
    _refreshPointerPeripherals() {
        if (this._pointerPeripheralsRequested || !this.host._svdPeripheralService || !this.host._liveWatchService)
            return;
        this._pointerPeripheralsRequested = true;
        const generation = (this._pointerPeripheralGeneration = (this._pointerPeripheralGeneration || 0) + 1);
        const apply = (model) => {
            if (generation === this._pointerPeripheralGeneration) this.host._liveWatchService.setPeripheralModel(model);
        };
        Promise.resolve()
            .then(() => this.host._svdPeripheralService.model())
            .then(apply, () => apply(null));
    }
    pruneSampleMap(map, keys) {
        const names = new Set();
        for (const key of Array.isArray(keys) ? keys : [keys]) {
            for (const i of this.host._context.workspaceState.get(key) || []) if (i && i.name) names.add(i.name);
        }
        for (const n of map.keys()) if (!names.has(n)) map.delete(n);
    }
    start(items, intervalMs, consumer = "graph", interactive = ["graph", "sidebar"].includes(consumer)) {
        if (this.exitUnconfirmed) return Promise.reject(exitUnconfirmed());
        if ((consumer === "refresh" || consumer === "restore") && !this.intent) return Promise.resolve();
        if (this.stopPromise || this._startPromise)
            return Promise.reject(Object.assign(new Error(this.host._t("live.starting")), { code: "PROBE_BUSY" }));
        this.host._historyFeed.resetWarnings();
        this.lastStartError = null;
        const generation = (this._startGeneration = (this._startGeneration || 0) + 1);
        const agentChart = consumer === "agent" && !this.agentChart && !this.host._livePanels.size;
        if (agentChart) {
            this.agentChart = { watchKey: CACHE_KEYS.watchList, latestSamples: new Map(), archiveOnly: true };
            this.invalidateConsumerTypes();
        }
        this._startPromise = this._start(intervalMs, interactive, generation, consumer === "rtt")
            .catch((error) => {
                const native = this.session?.options?.samplingBackend === "probe-rs";
                if (generation === this._startGeneration && this.intent && (!this.session || native)) {
                    this.intent = false;
                    this.host._samplingCoordinator.setDebugIntent(this.host._debugBridge, false);
                    if (native && !this.session.stopped) this.session.setSamplingEnabled(false);
                }
                if (agentChart) {
                    this.agentChart = null;
                    this.invalidateConsumerTypes();
                }
                if (generation === this._startGeneration) {
                    this.lastStartError = serializeError(error);
                    this.host._postConsumerStatuses(toUiError(error), true);
                }
                throw error;
            })
            .finally(() => {
                this._startPromise = null;
                this.host._postProbeOperationStatus();
            });
        this.host._postProbeOperationStatus();
        return this._startPromise;
    }
    async shareWithRtt() {
        if (this.session?.options?.backend !== "xrdap") return;
        if (this.session.options.nativeOnly)
            throw Object.assign(new Error("RTT requires an OpenOCD interface bound to the XR-DAP endpoint"), {
                code: "RTT_XRDAP_UNSUPPORTED"
            });
        await this.stop({ preserveIntent: true });
        if (this.intent) await this.start(undefined, this.intervalMs, "rtt");
    }
    async _start(intervalMs, interactive, generation, forRtt) {
        if (this.host._externalDebug?.active && this.host._debugBridge.hasSession) {
            this.lastDisconnect = null;
            this.intent = true;
            this.host._samplingCoordinator.setDebugIntent(this.host._debugBridge, true);
            this.host._postConsumerStatuses(this.host._debugBridge.status());
            return;
        }
        this.host._externalDebug?.assertPhysicalAvailable();
        const configuration = this.host._samplingConfiguration;
        configuration?.assertAvailable("sampling");
        const backendGeneration = configuration?.currentGeneration?.();
        const isStarting = (lease) => {
            if (generation !== this._startGeneration || lease?.released) return false;
            configuration?.assertGeneration?.(backendGeneration, "sampling");
            return true;
        };
        if (this.host._chartHistory) {
            const maxBytes =
                validation.clampInteger(
                    this._vscode.workspace.getConfiguration("emberprobe").get("chartHistoryMaxMiB", 512),
                    512,
                    64,
                    4096
                ) *
                1024 *
                1024;
            if (maxBytes !== this.host._chartHistory.options.maxBytes) {
                this.host._chartHistory.options.maxBytes = maxBytes;
                if (!this.host._chartHistory.failed) {
                    try {
                        const status = await this.host._chartHistory.request("setBudget", [maxBytes]);
                        if (status?.limited) this.host._historyFeed.warnLimited();
                    } catch (error) {
                        if (["CHART_HISTORY_FULL", "CHART_HISTORY_BACKPRESSURE"].includes(error.code))
                            this.host._historyFeed.warnLimited();
                        else throw error;
                    }
                }
            }
        }
        if (this.host._chartHistory?.failed) await this.host._historyFeed.recover();
        if (this.host._downloadRunning)
            throw Object.assign(new Error(this.host._t("live.downloadRunning")), { i18nKey: "live.downloadRunning" });
        if (this.host._chipInfoRunning)
            throw Object.assign(new Error(this.host._t("live.chipReading")), { i18nKey: "live.chipReading" });
        if (this.host._agentOps.readRunning)
            throw Object.assign(new Error(this.host._t("live.agentReading")), { i18nKey: "live.agentReading" });
        if (this.starting) throw Object.assign(new Error(this.host._t("live.starting")), { i18nKey: "live.starting" });
        if (!isStarting()) return;
        let debuggerCfg = null;
        let mcuCore = null;
        if (!this.host._backendRouter) {
            debuggerCfg =
                this.host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                (await this.host._probeConnectionService.resolveProbe());
            mcuCore = this.host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            if (!debuggerCfg || !mcuCore)
                throw Object.assign(new Error(this.host._t("live.needConfig")), { i18nKey: "live.needConfig" });
        }
        if (this.host._elfService?.workerPath && this.host._context.workspaceState.get(CACHE_KEYS.elfPath)) {
            await this.host._elfService.ready();
            await this.host._elfView.rebindPromise;
        }
        if (!isStarting()) return;
        assertNativeElf(this.nativeVariableSession(), this.host._elfService?.cache?.elf);
        {
            this.lastDisconnect = null;
            this.intent = true;
            this.host._samplingCoordinator.setDebugIntent(this.host._debugBridge, true);
        }
        if (intervalMs !== undefined) this.setIntervalMs(intervalMs);
        const activeItems = this.activeReadPlan();
        if (
            this.host._debugBridge.hasSession ||
            isSupportedDebugSession(this.host.debugLaunch.liveSession()) ||
            this.host.debugLaunch.starting ||
            this.host.debugLaunch.commandPending
        ) {
            const managedRunning =
                !!this.host.debugLaunch.managedServer &&
                !!this.host.debugLaunch.managedSessionId &&
                this.host._debugBridge.hasSession &&
                !this.host._debugBridge.paused;
            if (managedRunning && activeItems.length) {
                this.host.debugLaunch.handleTargetState({
                    state: "continued",
                    epoch: this.host._debugBridge.stopEpoch,
                    session: this.host._debugBridge.activeSession
                });
            }
            const status = managedRunning
                ? {
                      mode: "debug-running-connecting",
                      key: "live.debugSharedConnecting",
                      source: this.host.debugLaunch.managedServer.options?.backendId || "openocd",
                      canRead: false,
                      canWrite: false,
                      snapshotReady: false,
                      intentEnabled: true,
                      running: true
                  }
                : this.host._debugBridge.hasSession
                  ? this.host._debugBridge.status(activeItems.length ? {} : { key: "live.needVar" })
                  : {
                        mode:
                            this.host.debugLaunch.starting || this.host.debugLaunch.commandPending
                                ? "debug-running-waiting"
                                : "debug-session-conflict",
                        key:
                            this.host.debugLaunch.starting || this.host.debugLaunch.commandPending
                                ? "live.debugWaiting"
                                : "live.debugConflict",
                        source: "dap",
                        canRead: false,
                        canWrite: false,
                        snapshotReady: false
                    };
            this.host._postConsumerStatuses(status);
            return;
        }
        if (!activeItems.length) {
            this.host._postConsumerStatuses({ key: "live.needVar" });
            return;
        }
        this.host._backendRouter?.assertAvailable("sampling", { host: this.host, activeItems, interactive });
        {
            this.consumers.add("graph");
            this.consumers.add("sidebar");
        }
        if (this.running && this.session) {
            this.applySamplingPlan(this.session, this.activeReadPlan());
            if (intervalMs !== undefined) this.setIntervalMs(intervalMs);
            this.host._postConsumerStatuses({ key: "sb.sampling" });
            return;
        }
        if (!isStarting()) return;
        // RTT yields its own probe hold and re-attaches by borrowing this session once it is running.
        const sharedWithRtt = forRtt;
        const rttYielded = forRtt ? null : this.host._rtt?.yieldForRestart("liveWatch");
        if (rttYielded) await rttYielded;
        if (!isStarting()) return;
        const startingLease = this.host._probeCoordinator.acquire("liveStart");
        this._startLease = startingLease;
        try {
            const session = await startStandaloneSamplingSession(this, {
                activeItems,
                intervalMs,
                interactive,
                generation,
                startingLease,
                debuggerCfg,
                mcuCore,
                sharedWithRtt
            });
            if (!session || this.session !== session || !isStarting(startingLease)) return;
            assertNativeElf(session, this.host._elfService?.cache?.elf);
            this.captureAdaptiveSpeed(session);
            this.broadcastSamplingSpeedState();
            this.host._samplingCoordinator.setDeliveryHold(session);
            session.setSamplingEnabled(!!this.intent);
            this._lease = startingLease.transition("liveWatch");
            const fallbackStatus = this.intent && session.xrdapFallbackStatus;
            this.host._postConsumerStatuses(fallbackStatus || { key: this.intent ? "sb.sampling" : "sb.stopped" });
            const clockFallback = session.stats?.()?.xrdapClockFallback;
            if (clockFallback)
                this.host._postConsumerStatuses({
                    key: "live.xrdapClockFallback",
                    params: clockFallback,
                    severity: "warning"
                });
            this.host._rtt?.onSessionsChanged();
        } catch (error) {
            if (generation === this._startGeneration) {
                this.intent = false;
                this.host._samplingCoordinator.setDebugIntent(this.host._debugBridge, false);
            }
            // The launcher publishes the session before start() settles. This lease owns that session
            // even when creation succeeded and a later startup step rejected.
            if (this.session && !this.exitUnconfirmed && !this.closing) {
                this.exitUnconfirmed = true;
                try {
                    await stopSamplingSession(this.session, true);
                    this.session = null;
                    this._lease?.release();
                    this.exitUnconfirmed = false;
                } catch (cleanupError) {
                    if (this.session?.options?.samplingBackend !== "probe-rs") error = cleanupError;
                }
            }
            this.consumers.clear();
            throw error;
        } finally {
            if (!this.session) startingLease.release();
        }
    }
    stop(options = {}) {
        return stopStandaloneSampling(this, options);
    }
    _clearStoppedConsumers() {
        this.agentChart = null;
        this.invalidateConsumerTypes();
    }
}

module.exports = {
    LiveWatchController,
    POINTER_EXPANDED_ONLY_STATE_KEY,
    UNLIMITED_SAMPLING_STATE_KEY,
    MANUAL_SAMPLING_SPEED_STATE_KEY
};
