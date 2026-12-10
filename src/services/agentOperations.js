"use strict";
const path = require("path");
const elfSymbols = require("../elfSymbols");
const validation = require("../validation");
const agentPlans = require("./agentPlans");
const { selectPausedDebugReadSession } = require("./liveWatchService");
const { CACHE_KEYS } = require("../cacheKeys");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { listSymbols } = require("./agentSymbolList");
const { livePanelTabId } = require("./livePanelRegistry");
const { detectWorkspace, elfImages, cubeMxChipModels, matchingProbeRsChips } = require("../autoDetect");
const { chooseElf } = require("../hardware/targetDetection");
const { DEFAULT_CONFIGS } = require("../hardware/probeChoice");
const { XrDapSamplingSession } = require("../xrdapSession");
const {
    prepareXrDapConnection,
    xrDapSessionConfig,
    nativeOnlyXrDapSpec,
    canFallbackXrDap
} = require("../xrdapControllerHelper");
const { reportTargetIdentity, reportTargetMismatch } = require("../chip/targetIdentity");
const { withXrDapTarget } = require("./xrdapTargetSession");
const { assertNativeElf } = require("./nativeSamplingService");
const { isProbeRsOptions } = require("./hardwareBackend");

// What the Agent Bridge routes do on the probe: reads and multi-sample runs on their own short probe session (or the
// running sampling/debug session), sampling control, watch list additions, CSV export, fault reads, CubeMX runs and
// configuration changes. Each probe use goes through withProbe, which arbitrates against UI sampling and debugging.
// host is the MainViewProvider.
class AgentOperations {
    /**
     * @param {any} host
     * @param {{ vscode: any, ManagedOpenOcdSession: any, clock?: typeof SYSTEM_CLOCK }} modules Taken from the provider module, so tests can replace
     *     them through loadProvider.
     */
    constructor(host, { vscode, ManagedOpenOcdSession, clock = SYSTEM_CLOCK }) {
        this.host = host;
        this._vscode = vscode;
        this._ManagedOpenOcdSession = ManagedOpenOcdSession;
        this._XrDapSamplingSession = XrDapSamplingSession;
        this.clock = clock;
        this.readSession = null;
        this.readCancelled = false;
        this._sampleRuns = new Set();
        this._samplingStatus = null;
    }
    get readRunning() {
        return this.host._probeCoordinator?.isActive("agentRead") ?? false;
    }
    executeCubeMx(params) {
        return this._vscode.window.withProgress(
            {
                location: this._vscode.ProgressLocation.Notification,
                title: this.host._t("cubemx.generating"),
                cancellable: true
            },
            async (progress, token) => {
                const controller = new AbortController();
                const subscription = token.onCancellationRequested(() => controller.abort());
                progress.report({ message: this.host._t("cubemx.generating") });
                try {
                    return await this.host._cubemxService.execute(params || {}, controller.signal, (stage) =>
                        progress.report({ message: this.host._t("cubemx." + stage) })
                    );
                } finally {
                    subscription.dispose();
                }
            }
        );
    }
    async setConfiguration(values, context) {
        const updated = await this.host._configurationStore.update(values, context);
        if (Object.hasOwn(values || {}, "svd")) {
            const folder = this.host._svdManager.workspaceForElf();
            if (folder) {
                if (updated.svd)
                    await this.host._svdManager.importAndBind(
                        updated.svd,
                        folder,
                        this.host._svdManager.identityFor(folder),
                        {
                            source: "agent-workspace",
                            originalPath: updated.svd
                        }
                    );
                else await this.host._svdManager.library.bind(folder.uri, "");
            }
        }
        return this.host._configurationSnapshot();
    }
    async discoverProject() {
        const backend = this.host._samplingConfiguration?.status?.().backend || "openocd";
        if (backend === "probe-rs") return this._discoverProbeRsProject();
        const [projects, scripts] = await Promise.all([
            this.host._cubemxConfiguration.projectChoices(),
            this.host._availableOpenOcdScripts(false)
        ]);
        const result = await detectWorkspace(this._vscode, {
            ioc: projects.iocPath,
            mcu: this.host._context.workspaceState.get(CACHE_KEYS.mcuCore) || "",
            targets: scripts.targets,
            interfaces: scripts.interfaces,
            detectProbe: () => this.host._probeConnectionService.detectProbe()
        });
        return { ...projects, ...result };
    }
    async _discoverProbeRsProject() {
        const projects = await this.host._cubemxConfiguration.projectChoices();
        const cfg = this._vscode?.workspace?.getConfiguration?.("emberprobe");
        const hasCustomTarget = Boolean(String(cfg?.get?.("probeRsTargetDescription", "") || "").trim());
        const cwd = this.host._commandContext?.().cwd;
        const [images, models, inventory] = await Promise.all([
            elfImages(this._vscode),
            projects.iocPath ? cubeMxChipModels(projects.iocPath).catch(() => []) : [],
            this.host._connectedProbes?.scan?.().catch(() => ({ devices: [] })) || { devices: [] }
        ]);
        const { elf, rejected } = chooseElf(images, {
            arch: hasCustomTarget ? "" : "arm",
            projectDir: projects.iocPath ? path.dirname(projects.iocPath) : ""
        });
        const model = models.length === 1 && models[0].length <= 128 ? models[0] : "";
        let matches = [];
        let uniqueChip = "";
        let probeRsCatalogError = "";
        if (model && this.host._nativeSamplingService?.listChips) {
            try {
                const chips = await this.host._nativeSamplingService.listChips(cwd);
                matches = matchingProbeRsChips(model, chips);
                const [first] = matches;
                if (matches.length === 1 && matchingProbeRsChips(first.name.toUpperCase(), chips).length === 1)
                    uniqueChip = first.name;
            } catch (error) {
                probeRsCatalogError = error.message || String(error);
            }
        }
        const probeCandidates = [
            ...new Set((inventory?.devices || []).map((device) => DEFAULT_CONFIGS[device.family]).filter(Boolean))
        ];
        return {
            ...projects,
            backend: "probe-rs",
            elf,
            elfRejected: rejected,
            probeRsChip: uniqueChip,
            probeRsChipCandidates: matches.map((chip) => chip.name),
            ...(model ? { mcuModel: model } : {}),
            ...(probeRsCatalogError ? { probeRsCatalogError } : {}),
            mcu: "",
            mcuCandidates: [],
            mcuSource: projects.iocPath || "",
            mcuUnavailable: "",
            debugger: probeCandidates.length === 1 ? probeCandidates[0] : "",
            probeCandidates
        };
    }
    async exportCsv(params) {
        const panelId = params.panelId === undefined ? undefined : Number(params.panelId);
        const entry = this.livePanel(panelId, true);
        const names = Array.isArray(params.variables)
            ? Array.from(new Set(params.variables.map((value) => String(value || "").trim()).filter(Boolean)))
            : [];
        const from = params.from === undefined ? undefined : Number(params.from);
        const to = params.to === undefined ? Date.now() : Number(params.to);
        if (
            (from !== undefined && !Number.isFinite(from)) ||
            !Number.isFinite(to) ||
            (from !== undefined && from > to)
        ) {
            throw Object.assign(new Error("CSV export time range is invalid"), { code: "INVALID_CSV_RANGE" });
        }
        const scope = this.host._debugSamplingScope(entry.watchKey);
        const available = this.host._samplingArchive.status(scope).variables;
        if (!available.length) {
            throw Object.assign(new Error("The selected chart has no sampled series"), { code: "CSV_EXPORT_EMPTY" });
        }
        const selected = names.length
            ? names.flatMap((name) =>
                  available.filter((recorded) => recorded === name || recorded.startsWith(`${name} [`))
              )
            : available;
        const missing = names.filter(
            (name) => !available.some((recorded) => recorded === name || recorded.startsWith(`${name} [`))
        );
        if (missing.length) {
            throw Object.assign(new Error(`Chart series not found: ${missing.join(", ")}`), {
                code: "CSV_SERIES_NOT_FOUND",
                details: { missing }
            });
        }
        const result = await this.host._samplingArchive.readCsv({
            scope,
            names: [...new Set(selected)],
            fromMs: from,
            toMs: to
        });
        return {
            panelId: entry.panelId,
            names: [...new Set(selected)],
            from: result.firstValueTimestampMs,
            to: result.lastValueTimestampMs,
            seriesCount: result.seriesCount,
            rowCount: result.rows,
            // The archive stops recording once it hits its size cap while the chart keeps drawing, so
            // an Agent must be told the CSV covers less than the session it asked about.
            historyTruncated: result.limitReached === true,
            csv: result.csv
        };
    }
    livePanel(panelId, required = false) {
        if (panelId !== undefined && (!Number.isSafeInteger(panelId) || panelId < 1))
            throw Object.assign(new Error("panelId must be a positive integer"), { code: "INVALID_PARAMS" });
        const entry = panelId === undefined ? this.host._focusedLivePanel() : this.host._livePanels.get(panelId);
        if (required || panelId !== undefined) this.assertLivePanel(entry, panelId);
        return entry;
    }
    assertLivePanel(entry, panelId = entry?.panelId) {
        if (!entry?.ready || entry.disposed)
            throw Object.assign(new Error("The requested Live Watch panel is not open and ready"), {
                code: "LIVE_PANEL_NOT_OPEN",
                details: { panelId }
            });
    }
    listLivePanels() {
        const focused = this.host._focusedLivePanel();
        const panels = new Map();
        for (const group of this._vscode.window?.tabGroups?.all || []) {
            for (const tab of group.tabs) {
                const panelId = livePanelTabId(tab);
                if (panelId !== null)
                    panels.set(panelId, { panelId, title: tab.label, visible: tab.isActive === true, ready: false });
            }
        }
        for (const { panelId, panel, ready } of this.host._livePanels.values())
            panels.set(panelId, { panelId, title: panel.title, visible: panel.visible === true, ready });
        return {
            focusedPanelId: focused?.panelId ?? null,
            panels: [...panels.values()].sort((a, b) => a.panelId - b.panelId)
        };
    }
    historyStatus(params) {
        const entry = this.livePanel(params.panelId, true);
        return {
            panelId: entry.panelId,
            historyRevision: entry.historyRevision || 0,
            ...this.host._historyFeed.archiveStatus(entry)
        };
    }
    async clearHistory(params) {
        if (params.panelId === undefined || Object.keys(params).some((key) => key !== "panelId"))
            throw Object.assign(new Error("Clearing chart history takes only an explicit panelId"), {
                code: "INVALID_PARAMS"
            });
        const entry = this.livePanel(params.panelId, true);
        return { panelId: entry.panelId, historyRevision: await this.host._historyFeed.clear(entry) };
    }
    chartWatchPanel(params, destination) {
        if (destination === "sidebar") {
            if (params.panelId !== undefined)
                throw Object.assign(new Error("panelId requires the chart or both destination"), {
                    code: "INVALID_PARAMS"
                });
            return null;
        }
        return this.livePanel(params.panelId);
    }
    listWatch(params = {}) {
        let symbols = null;
        try {
            symbols = this.host.readElfSymbols().symbols;
        } catch {
            // Stored names are reported even while the ELF is unavailable.
        }
        const describe = (key) =>
            this.host._scalarWatchList(key).map((item) => {
                const displayName = this.host._variableDisplayName(item, symbols);
                return {
                    name: item.name,
                    ...(displayName && displayName !== item.name ? { displayName } : {}),
                    type: item.type || ""
                };
            });
        const panel = this.livePanel(params.panelId);
        return {
            sidebar: describe(CACHE_KEYS.sidebarWatchList),
            chart: { panelId: panel?.panelId ?? null, variables: describe(panel?.watchKey || CACHE_KEYS.watchList) }
        };
    }
    // Removes stored entries by raw name, display name or a composite prefix (sensor removes sensor.x, sensor[0]).
    // Sampling plans refresh through _saveWatchList; recorded chart history is kept.
    async removeWatch(params) {
        const names = Array.isArray(params?.variables) ? params.variables.map((name) => String(name).trim()) : [];
        if (!names.length || names.some((name) => !name))
            throw Object.assign(new Error("No variables supplied"), { code: "NO_VARIABLES" });
        const destination = params.destination || "sidebar";
        if (!["sidebar", "chart", "both"].includes(destination))
            throw Object.assign(new Error("destination must be sidebar, chart, or both"), {
                code: "INVALID_DESTINATION"
            });
        let resolveSymbol = null;
        try {
            resolveSymbol = elfSymbols.createSymbolResolver(this.host.readElfSymbols().symbols);
        } catch {
            // Without ELF metadata only stored names match.
        }
        // A display or file-qualified name (ep7, main.c::cfg) maps to the raw identity the list stores.
        const rawName = (name) => {
            try {
                const parsed = elfSymbols.parseMemberPath(name);
                const base = parsed ? parsed.base : name;
                return resolveSymbol ? resolveSymbol(base, name).name + name.slice(base.length) : null;
            } catch {
                return null;
            }
        };
        const covers = (stored, name) =>
            stored === name || stored.startsWith(`${name}.`) || stored.startsWith(`${name}[`);
        const results = {};
        const removeFrom = async (key, target) => {
            const current = this.host._scalarWatchList(key);
            const removed = new Set();
            const notFound = [];
            for (const name of names) {
                let hits = current.filter((item) => covers(item.name, name));
                const raw = hits.length ? null : rawName(name);
                if (raw) hits = current.filter((item) => covers(item.name, raw));
                if (!hits.length) notFound.push(name);
                for (const item of hits) removed.add(item.name);
            }
            if (removed.size)
                await this.host._saveWatchList(
                    key,
                    current.filter((item) => !removed.has(item.name))
                );
            results[target] = { removed: [...removed], notFound };
        };
        const panel = this.chartWatchPanel(params, destination);
        const chartKey = panel?.watchKey || CACHE_KEYS.watchList;
        if (destination === "sidebar" || destination === "both")
            await removeFrom(CACHE_KEYS.sidebarWatchList, "sidebar");
        if (destination === "chart" || destination === "both") {
            if (panel?.disposed) this.assertLivePanel(panel);
            await removeFrom(chartKey, "chart");
        }
        return results;
    }
    listVariables(params) {
        return listSymbols(this.host.readElfSymbols(), params || {});
    }
    async addWatch(params) {
        const names = Array.isArray(params.variables) ? params.variables.map(String) : [];
        if (!names.length) throw Object.assign(new Error("No variables supplied"), { code: "NO_VARIABLES" });
        const destination = params.destination || "sidebar";
        if (!["sidebar", "chart", "both"].includes(destination))
            throw Object.assign(new Error("destination must be sidebar, chart, or both"), {
                code: "INVALID_DESTINATION"
            });
        const panel = this.chartWatchPanel(params, destination);
        await this.host._elfView.prepareLayouts(names, { broadcast: true });
        const resolveSymbol = elfSymbols.createSymbolResolver(this.host.readElfSymbols().symbols);
        const resolved = [];
        const resolvedNames = new Set();
        // Requested base name -> raw ELF name, for requests that matched a display name.
        const aliases = {};
        const appendResolved = (item) => {
            if (!resolvedNames.has(item.name)) {
                resolvedNames.add(item.name);
                resolved.push(item);
            }
        };
        for (const rawName of names) {
            // Supports path syntax: sensor.x, buf[0], buf[1:5]
            const parsed = elfSymbols.parseMemberPath(rawName);
            const baseName = parsed ? parsed.base : rawName;
            // A bare name defined in several compilation units throws VARIABLE_AMBIGUOUS; the first match is never
            // added to the watch list.
            const symbol = resolveSymbol(baseName, rawName);
            if (symbol.name !== baseName) aliases[baseName] = symbol.name;
            // Watch lists persist raw ELF identities; normalizeWatchList does not resolve
            // display names, so a requested `ep7` must be stored as `_ZL3ep7`.
            const rawPath = parsed ? symbol.name + rawName.trim().slice(baseName.length) : symbol.name;
            const expanded = elfSymbols.expandedStaticLeaves(symbol, parsed);
            const expandedReference = expanded.some((leaf) => leaf.isReference);
            if (expanded.length && !expandedReference) {
                for (const leaf of expanded) appendResolved({ ...leaf, name: leaf.path });
                continue;
            }
            const runtime = require("./runtimeWatch").runtimeWatchEntry(
                rawPath,
                symbol,
                parsed?.segments || [],
                destination === "sidebar"
            );
            if (runtime) {
                appendResolved(runtime);
                continue;
            }
            if (expandedReference || require("../webview/runtime").requiresRuntimePath(symbol, parsed?.segments || []))
                throw Object.assign(new Error(`Invalid runtime member path: ${rawName}`), {
                    code: "INVALID_VARIABLE_PATH"
                });
            if (symbol.isComposite) {
                if (!symbol.compositeLayout)
                    throw Object.assign(new Error(`Composite variable has no DWARF layout: ${rawName}`), {
                        code: "UNSUPPORTED_VARIABLE"
                    });
                if (parsed && parsed.segments.length) {
                    const leaves = elfSymbols.expandCompositeLeaves(symbol, symbol.compositeLayout, parsed);
                    if (!leaves.length || leaves.some((leaf) => leaf.isReference))
                        throw Object.assign(new Error(`Invalid composite member path: ${rawName}`), {
                            code: "INVALID_VARIABLE_PATH"
                        });
                    for (const leaf of leaves) {
                        appendResolved({
                            name: leaf.path,
                            address: leaf.address,
                            size: leaf.size,
                            type: leaf.type,
                            ...(Number.isInteger(leaf.bitSize)
                                ? { bitSize: leaf.bitSize, bitOffset: leaf.bitOffset }
                                : {})
                        });
                    }
                } else {
                    appendResolved({
                        name: symbol.name,
                        address: symbol.address,
                        size: symbol.size,
                        type: "",
                        isComposite: true,
                        compositeLayout: symbol.compositeLayout
                    });
                }
            } else {
                if (!symbol.watchType)
                    throw Object.assign(new Error(`Variable is not a supported scalar: ${rawName}`), {
                        code: "UNSUPPORTED_VARIABLE"
                    });
                appendResolved({
                    name: symbol.name,
                    address: symbol.address,
                    size: symbol.size,
                    type: params.types?.[baseName] || symbol.watchType
                });
            }
        }
        // `added` and `alreadyPresent` report the stored raw identities; `resolvedNames`
        // maps each display-name request back to the raw name it was saved under.
        const results = Object.keys(aliases).length ? { resolvedNames: aliases } : {};
        const addTo = async (key, target) => {
            const current = this.host._scalarWatchList(key);
            const existing = new Set(current.map((item) => item.name));
            const added = resolved.filter((item) => !existing.has(item.name));
            await this.host._saveWatchList(key, current.concat(added));
            results[target] = {
                added: added.map((item) => item.name),
                alreadyPresent: resolved.filter((item) => existing.has(item.name)).map((item) => item.name)
            };
        };
        const chartKey = panel?.watchKey || CACHE_KEYS.watchList;
        if (panel?.disposed) this.assertLivePanel(panel);
        if (destination === "sidebar" || destination === "both") await addTo(CACHE_KEYS.sidebarWatchList, "sidebar");
        if (destination === "chart" || destination === "both") {
            if (panel?.disposed) this.assertLivePanel(panel);
            await addTo(chartKey, "chart");
        }
        return results;
    }
    // Plans each item separately: a resolution or layout failure of one variable goes to variableErrors without
    // affecting the rest of the batch. If all fail, the first error is thrown (keeping the error code of a
    // single-variable request), with details.variableErrors when several failed.
    _postSampling(running, key, params) {
        this._samplingStatus = running ? { running, key, params, agentOwned: true } : null;
        this.host._postLive({ type: "liveStatus", running, key, params, agentOwned: running });
    }
    // Each wait owns its timer: reads sharing a live or debug connection run concurrently, and a
    // shared timer let one wait clear another's, leaving that sample loop pending forever.
    // `run` is the sample loop's entry in _agentSampleRuns; cancelling the run ends its wait early.
    _waitInterval(intervalMs, run = null) {
        if (intervalMs <= 0) return Promise.resolve();
        return new Promise((resolve) => {
            let timer = null;
            const finish = () => {
                this.clock.cancel(timer);
                if (run?.wake === finish) run.wake = null;
                resolve(undefined);
            };
            if (run) run.wake = finish;
            timer = this.clock.schedule(finish, intervalMs);
        });
    }
    _wakeReadDelays() {
        for (const run of [...(this._sampleRuns || [])]) if (run.temporary) run.wake?.();
    }
    // sampling.stop must also end samples on a connection the Agent read borrows (live sampling or a
    // running/paused debug server), not only its own temporary probe session.
    _cancelSharedSamples() {
        for (const run of [...(this._sampleRuns || [])]) {
            if (run.temporary) continue;
            run.cancelled = true;
            run.wake?.();
        }
    }
    async _runSamples(params, count, intervalMs, syncStatus, context = null) {
        const layoutErrors = new Map();
        await this.host._elfView.prepareLayouts(params.variables, { layoutErrors });
        const { elfResult, plan, compositePlan, variableErrors } = agentPlans.readPlan(
            params,
            () => this.host.readElfSymbols(),
            layoutErrors
        );
        // Merges the actual reads of scalar and composite variables: each composite is read once by base address
        // (deduplicated by name) and navigated per path while decoding, so one struct is not read repeatedly.
        const readItems = [];
        const seenRead = new Set();
        for (const item of plan) {
            if (!seenRead.has(item.name)) {
                seenRead.add(item.name);
                readItems.push({ name: item.name, address: item.address, size: item.size });
            }
        }
        for (const comp of compositePlan) {
            if (!seenRead.has(comp.name)) {
                seenRead.add(comp.name);
                readItems.push(
                    comp.runtimeLayout ? { ...comp } : { name: comp.name, address: comp.address, size: comp.size }
                );
            }
        }

        return this.withProbe(
            async ({ session, source, temporary }) => {
                if (temporary && syncStatus)
                    this._postSampling(true, "live.agentSampling", { current: 0, total: count });
                const result = [];
                const effectiveIntervalMs = intervalMs;
                const run = { temporary, cancelled: false, wake: null };
                (this._sampleRuns ??= new Set()).add(run);
                const offAbort = context?.onAbort?.(() => {
                    run.cancelled = true;
                    run.wake?.();
                    if (temporary) void this.stopReadIfRunning();
                });
                try {
                    for (let index = 0; index < count; index++) {
                        if ((temporary && !this.readRunning) || run.cancelled)
                            throw Object.assign(new Error("Agent sampling was cancelled by the user"), {
                                code: "AGENT_READ_CANCELLED"
                            });
                        const sampleStart = this.clock.monotonicMs();
                        result.push(
                            agentPlans.decodeSample(
                                plan,
                                await session.readOnce(this.host._sampling.runtimeReadRanges(readItems, elfResult)),
                                compositePlan
                            )
                        );
                        if (temporary && syncStatus)
                            this._postSampling(true, "live.agentSampling", { current: index + 1, total: count });
                        // The interval runs from sample start to sample start, so read time does not stretch it.
                        if (index + 1 < count)
                            await this._waitInterval(
                                Math.max(0, effectiveIntervalMs - (this.clock.monotonicMs() - sampleStart)),
                                run
                            );
                    }
                } catch (error) {
                    error.details = {
                        ...error.details,
                        completedSamples: result.length,
                        requestedSamples: count,
                        intervalMs,
                        source,
                        lastSampleTimestamp: result.at(-1)?.timestamp ?? null
                    };
                    throw error;
                } finally {
                    offAbort?.();
                    this._sampleRuns.delete(run);
                }
                return {
                    source,
                    elf: elfResult.elf,
                    ...this.host._writes.firmwareConsistency(elfResult),
                    samples: result,
                    ...(variableErrors.length ? { partial: true, variableErrors } : {})
                };
            },
            { syncStatus, total: count, allowPausedDebugRead: true, elf: elfResult.elf }
        );
    }
    async prepareOpenOcdSession(cfg, adaptiveAdapterSpeed, assertActive) {
        const probes = this.host._probeConnectionService;
        const probe = this.host._context.workspaceState.get(CACHE_KEYS.debugger) || (await probes.resolveProbe());
        const target = this.host._context.workspaceState.get(CACHE_KEYS.mcuCore);
        assertActive();
        if (!probe || !target)
            throw Object.assign(new Error(this.host._t("live.needConfig")), {
                code: "CONFIG_INCOMPLETE",
                i18nKey: "live.needConfig"
            });
        const executable = await this.host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
        assertActive();
        if (!executable)
            throw Object.assign(new Error(this.host._t("live.notReady")), {
                code: "OPENOCD_NOT_READY",
                i18nKey: "live.notReady"
            });
        const { cwd } = this.host._commandContext();
        const connection = await probes.prepare({ executable, probe, target, sampling: true });
        assertActive();
        return {
            executable,
            isolated: true,
            transport: cfg.get("transport", "auto"),
            probe,
            target,
            ...connection,
            adaptiveAdapterSpeed,
            cwd,
            intervalMs: 10000
        };
    }

    async withProbe(handler, options = {}) {
        if (this.host._debugBridge.replBusy)
            throw Object.assign(new Error("Wait for the GDB console command before inspecting memory"), {
                code: "DEBUG_CONTROL_BUSY"
            });
        if (this.host._sampling.closing || this.host._sampling.exitUnconfirmed)
            throw Object.assign(new Error("The previous probe connection has not closed"), {
                code: "PROBE_EXIT_UNCONFIRMED"
            });
        const syncStatus = !!options.syncStatus;
        const total = options.total || 0;
        // If the UI is starting sampling, wait briefly for it to connect and then reuse the same Tcl session.
        const liveDeadline = Date.now() + 7000;
        while (this.host._sampling.starting && Date.now() < liveDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        let operationLease = null;
        let startOpenOcd = null;
        let reserved = false;
        let session =
            this.host._sampling.running &&
            (!options.peripheralAccess || (this.host._sampling.intent && !this.host._sampling.session?.stopped))
                ? this.host._sampling.session
                : null;
        let temporary = false;
        let managed;
        let source = "active-sampling";
        if (!session && options.allowPausedDebugRead) {
            session = selectPausedDebugReadSession(this.host._debugBridge);
            if (session) {
                managed = this.host.debugLaunch.managedServer;
                this.host._writes.assertGroupedReadElf();
                source = "debug-session";
            } else if (
                this.host.debugLaunch.managedServer &&
                this.host.debugLaunch.managedSessionId &&
                this.host._debugBridge.agentStatus().state === "running"
            ) {
                const server = (managed = this.host.debugLaunch.managedServer);
                if (server.capabilities?.runtimeRead === false)
                    throw Object.assign(new Error("Pause the selected core before reading multicore memory"), {
                        code: "DEBUG_RUNTIME_READ_UNSUPPORTED"
                    });
                session = options.peripheralAccess
                    ? server
                    : {
                          readOnce: async (items) => {
                              const plan = this.host._sampling.runtimeRamPlan(items, true);
                              const epoch = this.host._debugBridge.stopEpoch;
                              const samples = await server.readOnce(plan.allowed);
                              if (
                                  this.host._debugBridge.stopEpoch !== epoch ||
                                  this.host._debugBridge.agentStatus().state !== "running"
                              ) {
                                  throw Object.assign(new Error("Debug target state changed during the runtime read"), {
                                      code: "DEBUG_STATE_CHANGED",
                                      retryable: true
                                  });
                              }
                              return samples;
                          }
                      };
                const managedBackend = managed.options?.backendId || "openocd";
                source = managedBackend === "openocd" ? "debug-running-openocd" : `debug-running-${managedBackend}`;
            }
        }
        if (!session && options.peripheralAccess)
            throw Object.assign(new Error("Start sampling or debugging before accessing peripheral registers"), {
                code: "PERIPHERAL_SAMPLING_REQUIRED"
            });
        if (!session && options.confirmationId && this._writeReservation?.confirmationId === options.confirmationId) {
            const pending = this._takeWriteReservation();
            if (
                pending.expiresAt > this.clock.now() &&
                !pending.lease.released &&
                this.readSession === pending.session
            ) {
                session = pending.session;
                operationLease = pending.lease;
                reserved = true;
                temporary = true;
                source = "temporary-probe";
            } else {
                await this.stopReadIfRunning();
                throw Object.assign(new Error("Write confirmation is invalid or expired"), {
                    code: "WRITE_CONFIRMATION_INVALID"
                });
            }
        }
        if (!session) {
            const router = this.host._backendRouter;
            const resolved = router?.requireOperation("sampling", { allowOverlay: false });
            if (this.readRunning)
                throw Object.assign(new Error("Another Agent variable read is in progress"), {
                    code: "AGENT_READ_BUSY"
                });
            // An RTT-owned session is not shared; it gives way and comes back once this read ends.
            await this.host._rtt?.yieldOwnSession("agentRead");
            if (
                this.host._downloadRunning ||
                this.host._chipInfoRunning ||
                this.host.debugLaunch.starting ||
                this.host.debugLaunch.liveSession()
            ) {
                throw Object.assign(new Error("The debug probe is busy with another operation"), {
                    code: "PROBE_BUSY",
                    details: {
                        activeOperation:
                            this.host.debugLaunch.starting || this.host.debugLaunch.liveSession() ? "debug" : "probe",
                        debugState: this.host._debugBridge.agentStatus().state
                    }
                });
            }
            operationLease = this.host._probeCoordinator.acquire("agentRead");
            this._readLease = operationLease;
            this.readCancelled = false;
            let prepared;
            const preparation = new Promise((resolve) => {
                prepared = resolve;
            });
            this._readPreparation = preparation;
            const assertActive = () => {
                if (operationLease.released || this.readCancelled || this._readLease !== operationLease)
                    throw Object.assign(new Error("Agent variable read was cancelled"), {
                        code: "AGENT_READ_CANCELLED"
                    });
            };
            try {
                const sessionHandlers = {
                    onConnectionConfirmed: () => {
                        if (
                            !isProbeRsOptions(session.options) &&
                            !operationLease.released &&
                            this.readSession === session
                        )
                            void this.host._probeConnectionService.recordSuccess(session.options);
                    }
                };
                const probes = this.host._probeConnectionService;
                const cfg = this._vscode.workspace?.getConfiguration?.("emberprobe");
                const adaptiveAdapterSpeed = total > 1 ? "agent" : false;
                let probeOptions;
                if (resolved) {
                    router.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
                    const preparedOptions = await resolved.facet.prepareOptions({
                        host: this.host,
                        interactive: false,
                        adaptiveAdapterSpeed,
                        intervalMs: 10000,
                        fallbackIntervalMs: 10000,
                        deferTclPort: resolved.backend.id === "openocd",
                        assertActive
                    });
                    assertActive();
                    router.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
                    probeOptions = { ...preparedOptions, backendId: resolved.backend.id };
                } else {
                    probeOptions = await this.prepareOpenOcdSession(cfg, adaptiveAdapterSpeed, assertActive);
                }
                if (!resolved || resolved.backend.id === "openocd") {
                    const connection = await prepareXrDapConnection(probeOptions, cfg, probes.runOpenOcd);
                    assertActive();
                    router?.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
                    const xr = xrDapSessionConfig(connection, cfg);
                    if (!xr && nativeOnlyXrDapSpec(connection, cfg))
                        throw Object.assign(new Error("The XR-DAP endpoint requires a matching OpenOCD interface"), {
                            code: "XRDAP_OPENOCD_UNAVAILABLE"
                        });
                    startOpenOcd = async () => {
                        const port = connection.port ?? (await this.host._resolveTclPort(cfg));
                        assertActive();
                        router?.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
                        const fallback = {
                            ...connection,
                            port,
                            ...(session?.options?.backend === "xrdap" && connection.selectionIdentity?.kind === "usb"
                                ? { adapterSerial: connection.selectionIdentity.serial }
                                : {})
                        };
                        return resolved
                            ? resolved.facet.createSession(fallback, sessionHandlers, this._ManagedOpenOcdSession)
                            : new this._ManagedOpenOcdSession(fallback, sessionHandlers);
                    };
                    session = xr
                        ? new this._XrDapSamplingSession(
                              { ...xr, backendId: "xrdap", temporaryXrDap: true, clock: this.clock },
                              { ...sessionHandlers, onTargetIdentity: reportTargetIdentity }
                          )
                        : await startOpenOcd();
                } else {
                    if (options.elf) assertNativeElf({ options: probeOptions }, options.elf);
                    session = resolved.facet.createSession(probeOptions, sessionHandlers, this._ManagedOpenOcdSession);
                }
                this.readSession = session;
                temporary = true;
                source = "temporary-probe";
            } catch (error) {
                operationLease?.release();
                throw error;
            } finally {
                prepared();
                if (this._readPreparation === preparation) this._readPreparation = null;
            }
        }

        let completed = false;
        let retain = false;
        let started = reserved || !temporary;
        const assertActive = () => {
            if (temporary && (operationLease.released || this.readCancelled || this.readSession !== session))
                throw Object.assign(new Error("Agent variable read was cancelled"), { code: "AGENT_READ_CANCELLED" });
        };
        const ensureStarted = async () => {
            assertActive();
            if (!started) {
                try {
                    await session.start();
                    if (options.requireWrite && session.options?.backend === "xrdap" && !session.canWrite)
                        throw Object.assign(new Error("The XR-DAP probe does not support writes"), {
                            code: "XRDAP_UNSUPPORTED_FIRMWARE"
                        });
                    if (
                        options.requireWrite &&
                        session.options?.backend === "xrdap" &&
                        !/[1-9A-E]/i.test(session.identity?.cpuid || "")
                    )
                        throw Object.assign(new Error("Cannot verify the XR-DAP target before writing"), {
                            code: "PROBE_IDENTITY_UNVERIFIED"
                        });
                } catch (error) {
                    reportTargetMismatch(error);
                    if (
                        !startOpenOcd ||
                        session.options?.backend !== "xrdap" ||
                        !canFallbackXrDap(session.options, error)
                    )
                        throw error;
                    await this._confirmExit(session);
                    assertActive();
                    session = this.readSession = await startOpenOcd();
                    await session.start();
                }
                started = true;
            }
            assertActive();
        };
        try {
            if (temporary) {
                if (syncStatus) this._postSampling(true, "live.agentStarting", { total });
                if (!options.deferOpenOcd || session.options?.backend === "xrdap") await ensureStarted();
            }
            if (options.elf) assertNativeElf(managed || session, options.elf);
            const result = await handler({ session, source, temporary, ensureStarted });
            if (temporary && options.holdWriteConfirmation && session.options?.selectionIdentity?.kind === "serial") {
                assertActive();
                retain = this._reserveWriteConfirmation(session, operationLease, result);
            }
            completed = true;
            return result;
        } finally {
            if (temporary && !retain) {
                await this._confirmExit(session);
                if (this.readSession === session) this.readSession = null;
                operationLease?.release();
                if (this._readLease === operationLease) this._wakeReadDelays();
                if (syncStatus && this._readLease === operationLease) {
                    const key = this.readCancelled
                        ? "live.agentStopped"
                        : completed
                          ? "live.agentDone"
                          : "live.agentFailed";
                    this._postSampling(false, key, { total });
                }
                if (this._readLease === operationLease) this.readCancelled = false;
            }
        }
    }
    async _confirmExit(session) {
        if ((await session.stop()) === false)
            throw Object.assign(new Error("Hardware session exit has not been confirmed"), {
                code: "PROBE_EXIT_UNCONFIRMED"
            });
    }

    _reserveWriteConfirmation(session, lease, result) {
        const expiresAt = Date.parse(result?.expiresAt);
        const delay = expiresAt - this.clock.now();
        if (!result?.confirmationRequired || !result.confirmationId || !(delay > 0)) return false;
        const pending = { session, lease, confirmationId: result.confirmationId, expiresAt, timer: null };
        pending.timer = this.clock.schedule(() => {
            if (this._writeReservation !== pending) return;
            void Promise.resolve(this.stopReadIfRunning()).catch(() => {});
        }, delay);
        pending.timer?.unref?.();
        this._writeReservation = pending;
        return true;
    }

    _takeWriteReservation() {
        const pending = this._writeReservation;
        this._writeReservation = null;
        if (pending) this.clock.cancel(pending.timer);
        return pending;
    }

    cancelPendingWrite() {
        return this._writeReservation ? this.stopReadIfRunning() : null;
    }
    async readVariables(params) {
        const result = await this._runSamples(params, 1, 0, false);
        return {
            source: result.source,
            elf: result.elf,
            firmwareConsistency: result.firmwareConsistency,
            ...(result.warnings ? { warnings: result.warnings } : {}),
            ...result.samples[0],
            ...(result.variableErrors ? { partial: true, variableErrors: result.variableErrors } : {})
        };
    }
    async sampleVariables(params, _syncStatus = true, context = null) {
        const count = validation.clampInteger(params.count, 10, 2, 1000);
        const intervalMs = validation.clampInteger(params.intervalMs, 200, 5, 60000);
        return this._runSamples(params, count, intervalMs, true, context);
    }
    // Reads and decodes the Cortex-M fault registers; shares the _chipInfoRunning lock with chip.read (only one
    // one-shot OpenOCD process at a time)
    async readFault() {
        const busy = (key, code) => {
            throw Object.assign(new Error(this.host._t(key)), { i18nKey: key, code });
        };
        const router = this.host._backendRouter;
        const faultResolved = router?.requireOperation("faultRead");
        if (this.host._chipInfoRunning) busy("chip.reading", "CHIP_READ_RUNNING");
        if (this.host._downloadRunning) busy("chip.busyDownload", "PROBE_BUSY");
        if (this.host._sampling.running) busy("chip.busyLive", "PROBE_BUSY");
        if (this.readRunning) busy("chip.busyAgent", "PROBE_BUSY");
        if (this.host.debugLaunch.starting || this.host.debugLaunch.liveSession()) busy("chip.busyDebug", "PROBE_BUSY");
        const elfLoad = this.host._elfService.load().catch(() => null);
        if (faultResolved && faultResolved.backend.id !== "openocd") {
            await this.host._rtt?.yieldOwnSession("chipInfo");
            this.host._chipInfoLease = this.host._probeCoordinator.acquire("chipInfo");
            try {
                const { cwd } = this.host._commandContext();
                await elfLoad;
                router.assertOperationCurrent(faultResolved, "faultRead");
                return await faultResolved.facet.read({ cwd }, () => this.host.readElfSymbols().functions || []);
            } finally {
                this.host._chipInfoLease?.release();
            }
        }
        const debuggerCfg =
            this.host._context.workspaceState.get(CACHE_KEYS.debugger) ||
            (await this.host._probeConnectionService.resolveProbe());
        const mcuCore = this.host._context.workspaceState.get(CACHE_KEYS.mcuCore);
        if (!debuggerCfg || !mcuCore) busy("chip.needConfig", "CONFIG_INCOMPLETE");
        await this.host._rtt?.yieldOwnSession("chipInfo");
        const lease = this.host._probeCoordinator.acquire("chipInfo");
        this.host._chipInfoLease = lease;
        let exitUnconfirmed = false;
        try {
            const cfg = this._vscode.workspace.getConfiguration("emberprobe");
            const executable = await this.host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
            if (!executable) busy("chip.notReady", "OPENOCD_NOT_READY");
            const { cwd } = this.host._commandContext();
            await elfLoad;
            router?.assertOperationCurrent(faultResolved, "faultRead");
            const probes = this.host._probeConnectionService;
            const options = {
                executable,
                transport: cfg.get("transport", "auto"),
                probe: debuggerCfg,
                target: mcuCore,
                ...(await probes.prepare({ executable, probe: debuggerCfg, target: mcuCore })),
                cwd
            };
            const functions = () => this.host.readElfSymbols().functions || [];
            return await withXrDapTarget(
                options,
                cfg,
                probes,
                (session) => this.host._faultService.read(options, functions, () => session.readFaultInfo()),
                () => this.host._faultService.read(options, functions),
                {
                    assertLease: () => {
                        if (lease.released) busy("chip.busyAgent", "PROBE_BUSY");
                        router?.assertOperationCurrent(faultResolved, "faultRead");
                    }
                }
            );
        } catch (error) {
            exitUnconfirmed = error.code === "PROBE_EXIT_UNCONFIRMED";
            throw error;
        } finally {
            if (!exitUnconfirmed) {
                lease.release();
                if (this.host._chipInfoLease === lease) this.host._chipInfoLease = null;
            }
        }
    }
    // Background generation has no withProgress window of its own (the Bridge call returns an operationId immediately),
    // so a cancellable notification is attached to the running operation, reusing the existing progress and cancel
    // handling
    startCubeMxOperation(params) {
        return this.host._cubemxService.start(params).then((started) => {
            if (started?.operationId) this.showCubeMxProgress(started.operationId);
            return started;
        });
    }
    showCubeMxProgress(operationId) {
        const execution = this.host._cubemxService.activeExecutions.get(operationId);
        if (!execution) return;
        this._vscode.window.withProgress(
            {
                location: this._vscode.ProgressLocation.Notification,
                title: this.host._t("cubemx.generating"),
                cancellable: true
            },
            async (progress, token) => {
                progress.report({ message: this.host._t("cubemx.generating") });
                const subscription = token.onCancellationRequested(() =>
                    this.host._cubemxService.cancel({ operationId })
                );
                try {
                    await execution;
                } finally {
                    subscription.dispose();
                }
            }
        );
    }
    /** @param {{ intervalMs?: number }} params */
    async controlSampling(action, params = {}) {
        const limits = this.host._sampling?._samplingLimits?.() || { minIntervalMs: 5, maxIntervalMs: 10000 };
        const minMs = Number.isFinite(limits.minIntervalMs) && limits.minIntervalMs > 0 ? limits.minIntervalMs : 5;
        const maxMs =
            Number.isFinite(limits.maxIntervalMs) && limits.maxIntervalMs >= minMs ? limits.maxIntervalMs : 10000;
        const intervalValid =
            params?.intervalMs === undefined ||
            (typeof params.intervalMs === "number" &&
                Number.isFinite(params.intervalMs) &&
                params.intervalMs >= minMs &&
                params.intervalMs <= maxMs &&
                (minMs >= 1 ? Number.isInteger(params.intervalMs) : true));
        if (
            !params ||
            typeof params !== "object" ||
            Array.isArray(params) ||
            Object.keys(params).some((key) => action !== "start" || key !== "intervalMs") ||
            !intervalValid
        ) {
            throw Object.assign(
                new Error(
                    minMs >= 1
                        ? `Sampling accepts only an integer intervalMs from ${minMs} to ${maxMs} on start`
                        : `Sampling accepts only a numeric intervalMs from ${minMs} to ${maxMs} on start`
                ),
                {
                    code: "INVALID_PARAMS"
                }
            );
        }
        if (action === "start") {
            // Use the same watch union, probe ownership and UI notifications as the sidebar.
            await this.host._sampling.start(
                undefined,
                params.intervalMs ?? this.host._sampling.intervalMs,
                "agent",
                false
            );
        } else if (action === "stop") {
            // Cancel Agent samples (temporary or on a borrowed connection) as well as persistent sampling;
            // leave debugging active.
            this._cancelSharedSamples();
            const agentStopped = this.stopReadIfRunning();
            const liveStopped = this.host._sampling.stop({ variablesOnly: true });
            await Promise.all([agentStopped, liveStopped]);
        }
        return {
            ...this.host._sampling.status(),
            starting: this.host._sampling.starting,
            intervalMs: this.host._sampling.intervalMs,
            settings: this.host._sampling.settings?.()
        };
    }
    stopReadIfRunning() {
        this._takeWriteReservation();
        if (!this.readRunning && !this.readSession) return null;
        this.readCancelled = true;
        this._wakeReadDelays();
        this._postSampling(false, "live.agentStopped");
        const session = this.readSession;
        const lease = this._readLease;
        if (!session) return this._readPreparation || null;
        return Promise.resolve(session.stop()).then((closed) => {
            if (closed === false)
                throw Object.assign(new Error("Hardware session exit has not been confirmed"), {
                    code: "PROBE_EXIT_UNCONFIRMED"
                });
            if (this.readSession === session) this.readSession = null;
            lease?.release();
        });
    }
}

module.exports = { AgentOperations };
