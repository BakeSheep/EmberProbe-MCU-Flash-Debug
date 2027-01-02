"use strict";
const elfSymbols = require("../elfSymbols");
const fs = require("node:fs");
const path = require("node:path");
const { projectFolder, workspaceOutputPath, workspaceCsvPath } = require("../fileIdentity");
const validation = require("../validation");
const agentPlans = require("./agentPlans");
const { newSummary, addValue } = require("./agentHistory");
const { selectPausedDebugReadSession } = require("./liveWatchService");
const { CACHE_KEYS } = require("../cacheKeys");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { listSymbols } = require("./agentSymbolList");
const { livePanelTabId } = require("./livePanelRegistry");
const { createDefaultBackendRouter, backendError } = require("../backends");
const { assertSessionElfMatches, sessionPolicyFor } = require("./samplingSessionLauncher");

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
        this._fallbackRouter = null;
        this.clock = clock;
        this.readSession = null;
        this.readCancelled = false;
        this._sampleRuns = new Set();
        this._samplingStatus = null;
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
    get readRunning() {
        return this.host._probeCoordinator?.isActive("agentRead") ?? false;
    }
    executeCubeMx(params, context) {
        return this._vscode.window.withProgress(
            {
                location: this._vscode.ProgressLocation.Notification,
                title: this.host._t("cubemx.generating"),
                cancellable: true
            },
            async (progress, token) => {
                const controller = new AbortController();
                const off = context?.onAbort?.(() => controller.abort());
                const subscription = token.onCancellationRequested(() => controller.abort());
                progress.report({ message: this.host._t("cubemx.generating") });
                try {
                    return await this.host._cubemxService.execute(params || {}, controller.signal, (stage) =>
                        progress.report({ message: this.host._t("cubemx." + stage) })
                    );
                } finally {
                    off?.();
                    subscription.dispose();
                }
            }
        );
    }
    async setConfiguration(values, context, checkSelection = undefined) {
        const updated = await this.host._configurationStore.update(values, context, checkSelection);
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
    buildStatus() {
        const { isBuildRunning, isBuildBeforeFlashEnabled } = require("./preFlashBuild");
        return { running: isBuildRunning(this.host), buildBeforeFlash: isBuildBeforeFlashEnabled(this._vscode) };
    }
    async buildProject({ preset, directory }, context, checkSelection = undefined) {
        const { runPreFlashBuild, validCmakePreset, readCmakePresets } = require("./preFlashBuild");
        if (preset !== undefined && !validCmakePreset(preset))
            throw Object.assign(new Error("Invalid CMake preset"), { code: "INVALID_PARAMS" });
        const { workspace, window } = this._vscode;
        if (
            directory !== undefined &&
            (typeof directory !== "string" || !directory.trim() || directory.length > 512 || /[\0\r\n]/.test(directory))
        )
            throw Object.assign(new Error("Invalid project directory"), { code: "INVALID_PARAMS" });
        const project = () => {
            const root = workspace.workspaceFolders?.[0]?.uri.fsPath;
            if (!root || workspace.workspaceFolders.length !== 1 || workspace.isTrusted !== true)
                throw Object.assign(new Error("Build needs one trusted workspace folder"), {
                    code: "BUILD_WORKSPACE_REQUIRED"
                });
            let elfPath = this.host._configurationStore.snapshot().elf || "";
            if (elfPath) {
                if (fs.existsSync(elfPath)) {
                    const expected = workspaceOutputPath(root, path.relative(root, elfPath), "elf");
                    if (fs.existsSync(expected) && fs.realpathSync(expected) !== expected)
                        throw Object.assign(new Error("Select a project ELF"), { code: "PATH_OUTSIDE_WORKSPACE" });
                } else {
                    // A stale/deleted ELF from a previous clean must not block rebuilding the project.
                    elfPath = "";
                }
            }
            return { root, elfPath };
        };
        const initial = project();
        const folder = projectFolder(initial.root);
        if (directory === undefined) {
            const choices = await this.host._cubemxConfiguration?.projectChoices?.();
            if (choices?.iocCandidates?.length > 1)
                throw Object.assign(new Error("Multiple projects. Specify directory (use . for the workspace root)."), {
                    code: "INVALID_PARAMS"
                });
            if (choices?.iocPath) directory = path.relative(initial.root, path.dirname(choices.iocPath)) || ".";
        }
        const projectRoot =
            !directory || directory === "." ? initial.root : workspaceOutputPath(initial.root, directory, "directory");
        const projectIdentity = projectFolder(projectRoot);
        if (projectRoot !== initial.root && preset === undefined) {
            const presets = readCmakePresets(projectRoot);
            if (presets.length !== 1)
                throw Object.assign(new Error("Specify a CMake preset for this project directory"), {
                    code: "INVALID_PARAMS",
                    details: { availablePresets: presets }
                });
            preset = presets[0];
        }
        const fullAllowed = Boolean(this.host._agentPermissions?.isAllowed?.());
        if (!fullAllowed) {
            const approve = this.host._t("agent.buildApprove");
            const answer = await window.showWarningMessage(
                this.host._t("agent.buildPrompt"),
                {
                    modal: true,
                    detail: preset
                        ? projectRoot + "\ncmake --preset " + preset + "\ncmake --build --preset " + preset
                        : projectRoot
                },
                approve
            );
            if (!approve || answer !== approve || context?.aborted)
                throw Object.assign(new Error("Build cancelled"), { code: "BUILD_CANCELLED" });
        }
        const assertCurrent = () => {
            checkSelection?.();
            if (context?.aborted) throw Object.assign(new Error("Build cancelled"), { code: "BUILD_CANCELLED" });
            projectFolder(initial.root, folder);
            projectFolder(projectRoot, projectIdentity);
            const current = project();
            if (initial.root !== current.root)
                throw Object.assign(new Error("Project changed"), { code: "CONTEXT_STALE" });
        };
        assertCurrent();
        const built = await runPreFlashBuild({
            host: this.host,
            vscode: this._vscode,
            elfPath: initial.elfPath,
            projectRoot,
            context,
            preset,
            assertCurrent
        });
        assertCurrent();
        const warnings = [];
        // Synchronously settle ELF index refresh after build so immediate workspace_status/flash_program sees new ELF.
        try {
            if (typeof this.host._elfView?.refreshBindings === "function") {
                await this.host._elfView.refreshBindings();
            } else {
                this.host._elfService?.invalidate?.();
                await this.host._elfService?.load?.();
            }
        } catch (error) {
            warnings.push({ stage: "elfIndex", code: error.code, message: error.message });
        }
        const elfCandidates = [];
        let elfRejected = [];
        try {
            const discovered = await this.discoverProject(projectRoot === initial.root ? undefined : projectRoot);
            if (discovered.elf) elfCandidates.push(discovered.elf);
            elfRejected = discovered.elfRejected?.slice(0, 16) || [];
        } catch (error) {
            warnings.push({ stage: "elfDiscovery", code: error.code, message: error.message });
        }
        return {
            ...built,
            projectRoot,
            elfCandidates,
            ...(elfRejected.length ? { elfRejected } : {}),
            ...(warnings.length ? { warnings } : {})
        };
    }
    async discoverProject(projectRoot = undefined) {
        const activeBackend = this._router().activeBackend();
        if (typeof activeBackend?.facets?.discovery?.discoverProject === "function") {
            return activeBackend.facets.discovery.discoverProject(projectRoot);
        }
        throw backendError("BACKEND_UNSUPPORTED", `Backend ${activeBackend.id} does not support project discovery`);
    }
    _hasReadyLivePanel() {
        for (const entry of this.host._livePanels?.values?.() || []) {
            if (entry?.ready && !entry.disposed) return true;
        }
        return false;
    }
    _channelFilters(entry, scope) {
        const items = entry?.historyItems || this.host._historyFeed?.itemsByScope?.get(scope);
        if (!Array.isArray(items) || !items.length) return undefined;
        const filters = {};
        let any = false;
        for (const item of items) {
            const key = item.type ? `${item.name} [${item.type}]` : item.name;
            const filter = {};
            if (item.historyIdentity) filter.identity = item.historyIdentity;
            if (Number.isFinite(item.historyFromMs)) filter.historyFromMs = item.historyFromMs;
            if (filter.identity || filter.historyFromMs !== undefined) {
                filters[key] = filter;
                any = true;
            }
        }
        return any ? filters : undefined;
    }
    historyEntry(panelId, allowEmpty = false) {
        if (panelId === undefined && !this.host._focusedLivePanel()) {
            if (this.host._sampling?.agentChart) return this.host._sampling.agentChart;
            const watchKey = CACHE_KEYS.watchList;
            if (
                !this._hasReadyLivePanel() &&
                (allowEmpty || this.host._samplingArchive?.status(this.host._debugSamplingScope(watchKey)).rows)
            )
                return { watchKey, archiveOnly: true };
        }
        return this.livePanel(panelId, true);
    }
    chartContext(entry) {
        const scope = this.host._debugSamplingScope(entry.watchKey);
        const revision = entry.historyRevision || 0;
        const generation = this.host._samplingArchive?.generations?.get(scope);
        const check = (code = "HISTORY_CURSOR_STALE") => {
            if (
                entry.disposed ||
                scope !== this.host._debugSamplingScope(entry.watchKey) ||
                revision !== (entry.historyRevision || 0) ||
                generation !== this.host._samplingArchive?.generations?.get(scope)
            )
                throw Object.assign(new Error("Chart changed during request"), { code });
        };
        return { scope, revision, check };
    }
    async queryHistory(params, context) {
        const entry = this.historyEntry(params.panelId, true);
        const { scope, revision, check } = this.chartContext(entry);
        const channelFilters = params.cursor === undefined ? this._channelFilters(entry, scope) : undefined;
        const queryParams = channelFilters ? { ...params, channelFilters } : params;
        const value = await this.host._samplingArchive.readHistory(
            scope,
            queryParams,
            this.clock.now(),
            (query) =>
                !this.host._chartHistory || this.host._chartHistory.failed
                    ? require("./agentHistory").scanHistory(query)
                    : this.host._chartHistory.request("agentHistory", [query]),
            context
        );
        check();
        return { panelId: entry.panelId, historyRevision: revision, ...value };
    }
    async exportCsv(params, checkSelection = undefined) {
        const panelId = params.panelId === undefined ? undefined : Number(params.panelId);
        const entry = this.historyEntry(panelId);
        const names = Array.isArray(params.variables)
            ? Array.from(new Set(params.variables.map((value) => String(value || "").trim()).filter(Boolean)))
            : [];
        const to = params.to === undefined ? this.clock.now() : Number(params.to);
        if (params.lastSeconds !== undefined) {
            const ls = Number(params.lastSeconds);
            if (params.from !== undefined || !Number.isFinite(ls) || ls <= 0) {
                throw Object.assign(new Error("CSV export time range is invalid"), { code: "INVALID_CSV_RANGE" });
            }
        }
        const from =
            params.from !== undefined
                ? Number(params.from)
                : params.lastSeconds !== undefined
                  ? to - Number(params.lastSeconds) * 1000
                  : undefined;
        if (
            (from !== undefined && !Number.isFinite(from)) ||
            !Number.isFinite(to) ||
            (from !== undefined && from > to)
        ) {
            throw Object.assign(new Error("CSV export time range is invalid"), { code: "INVALID_CSV_RANGE" });
        }
        const { scope, check: checkChart } = this.chartContext(entry);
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
        const channelFilters = this._channelFilters(entry, scope);
        const request = {
            scope,
            names: [...new Set(selected)],
            fromMs: from,
            toMs: to,
            ...(channelFilters ? { channelFilters } : {})
        };
        const archive = this.host._samplingArchive;
        let result;
        let output;
        if (params.outputPath !== undefined) {
            const workspace = this._vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            output = workspaceCsvPath(workspace, params.outputPath);
            await fs.promises.mkdir(path.dirname(output), { recursive: true });
            const check = () => {
                checkSelection?.();
                checkChart("CSV_EXPORT_CANCELLED");
                if (
                    this._vscode.workspace.isTrusted === false ||
                    this._vscode.workspace.workspaceFolders?.[0]?.uri.fsPath !== workspace ||
                    workspaceCsvPath(workspace, params.outputPath) !== output
                )
                    throw Object.assign(new Error("Export context changed"), { code: "CSV_EXPORT_CANCELLED" });
            };
            check();
            result = await archive.exportCsv({
                ...request,
                outputPath: output,
                maxOutputBytes: 64 * 1024 * 1024,
                beforePublish(rows) {
                    check();
                    if (!rows)
                        throw Object.assign(new Error("No chart samples in this range"), { code: "CSV_EXPORT_EMPTY" });
                }
            });
        } else {
            result = await archive.readCsv({ ...request, inlineBytes: params.boundedInline ? 32768 : undefined });
            checkSelection?.();
            checkChart();
        }
        return {
            panelId: entry.panelId,
            names: [...new Set(selected)],
            from: result.firstValueTimestampMs,
            to: result.lastValueTimestampMs,
            seriesCount: result.seriesCount,
            rowCount: result.rows,
            // The archive stops recording once it hits its size cap while the chart keeps drawing, so
            // an Agent must be told the CSV covers less than the session it asked about.
            historyTruncated: result.limitReached === true || archive.limitReached === true,
            ...(output
                ? { output, bytes: result.bytes }
                : result.csvOmitted
                  ? {
                        csvOmitted: true,
                        bytes: result.bytes,
                        nextStep: "Use outputPath or chart_history_query for a bounded page."
                    }
                  : { csv: result.csv })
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
        if (!entry?.ready || entry.disposed) {
            let backgroundHistoryAvailable = false;
            if (panelId !== undefined) {
                const fallback =
                    this.host._sampling?.agentChart ||
                    (!this._hasReadyLivePanel() ? { watchKey: CACHE_KEYS.watchList, archiveOnly: true } : null);
                if (fallback) {
                    const rows = this.host._samplingArchive?.status(
                        this.host._debugSamplingScope(fallback.watchKey)
                    )?.rows;
                    backgroundHistoryAvailable = Boolean(rows > 0);
                }
            }
            throw Object.assign(
                new Error(
                    backgroundHistoryAvailable
                        ? "The requested Live Watch panel is not open and ready; background chart history is available if you omit panelId"
                        : "The requested Live Watch panel is not open and ready"
                ),
                {
                    code: "LIVE_PANEL_NOT_OPEN",
                    details: {
                        panelId,
                        ...(backgroundHistoryAvailable ? { backgroundHistoryAvailable: true, omitPanelId: true } : {})
                    }
                }
            );
        }
    }
    listLivePanels() {
        const focused = this.host._focusedLivePanel();
        const panels = new Map();
        for (const group of this._vscode.window?.tabGroups?.all || []) {
            for (const tab of group.tabs) {
                const panelId = livePanelTabId(tab);
                if (panelId !== null)
                    panels.set(panelId, {
                        panelId,
                        title: tab.label,
                        visible: tab.isActive === true,
                        ready: false
                    });
            }
        }
        for (const { panelId, panel, ready } of this.host._livePanels.values())
            panels.set(panelId, { panelId, title: panel.title, visible: panel.visible === true, ready });
        return {
            focusedPanelId: focused?.panelId ?? null,
            panels: [...panels.values()].sort((a, b) => a.panelId - b.panelId)
        };
    }
    /** @param {{ panelId?: number }} [params] */
    historyStatus(params = {}) {
        const entry = this.historyEntry(params.panelId, true);
        const { error, ...rest } = this.host._historyFeed.archiveStatus(entry);
        const source = entry.panelId !== undefined ? "panel" : entry.archiveOnly ? "archive" : "background";
        return {
            source,
            ...(entry.panelId !== undefined ? { panelId: entry.panelId } : { omitPanelId: true }),
            historyRevision: entry.historyRevision || 0,
            hasHistory: rest.rows > 0,
            ...rest,
            ...(error ? { error } : {})
        };
    }
    /** @param {{ panelId?: number }} [params] */
    async clearHistory(params = {}) {
        if (
            !params ||
            typeof params !== "object" ||
            Array.isArray(params) ||
            Object.keys(params).some((key) => key !== "panelId") ||
            (params.panelId === undefined && this._hasReadyLivePanel())
        )
            throw Object.assign(new Error("Clearing chart history requires panelId when a Live Watch panel is open"), {
                code: "INVALID_PARAMS"
            });
        const entry = this.historyEntry(params.panelId, true);
        const historyRevision = await this.host._historyFeed.clear(entry);
        return {
            ...(entry.panelId !== undefined ? { panelId: entry.panelId } : { omitPanelId: true }),
            historyRevision
        };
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
        const covers = (stored, name) => {
            if (stored === name) return true;
            if (!stored.startsWith(name)) return false;
            const rest = stored.slice(name.length);
            if (rest.startsWith("[") || rest.startsWith("->")) return true;
            if (!rest.startsWith(".")) return false;
            return !/^\.\d+(?=\.|\[|->|$)/.test(rest);
        };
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
    describeVariable(params) {
        return require("./agentSymbolList").describeVariable(this.host, params);
    }
    async chartFft({ panelId, variables, from, to, lastSeconds, removeDc, window, fftSize }) {
        const resolvedTo = to === undefined ? this.clock.now() : Number(to);
        if (lastSeconds !== undefined) {
            const ls = Number(lastSeconds);
            if (from !== undefined || !Number.isFinite(ls) || ls <= 0)
                throw Object.assign(new Error("lastSeconds cannot be combined with from"), {
                    code: "INVALID_CSV_RANGE"
                });
        }
        const resolvedFrom =
            from !== undefined
                ? Number(from)
                : lastSeconds !== undefined
                  ? resolvedTo - Number(lastSeconds) * 1000
                  : NaN;
        if (
            !Array.isArray(variables) ||
            !variables.length ||
            variables.length > 8 ||
            variables.some((v) => typeof v !== "string" || !v.trim() || v.length > 512) ||
            !Number.isFinite(resolvedFrom) ||
            !Number.isFinite(resolvedTo) ||
            resolvedFrom >= resolvedTo
        )
            throw Object.assign(new Error("Select 1..8 series and a time range"), { code: "INVALID_PARAMS" });
        const entry = this.historyEntry(panelId, true);
        const { scope, check } = this.chartContext(entry);
        const configuredItems = entry.historyItems || this.host._historyFeed?.itemsByScope?.get(scope);
        const archiveVars = this.host._samplingArchive?.status?.(scope)?.variables || [];
        const resolvedNames = [];
        const knownKeys = new Map();
        if (Array.isArray(configuredItems) && configuredItems.length) {
            for (const item of configuredItems) {
                knownKeys.set(item.name, item.name);
                if (item.type) knownKeys.set(`${item.name} [${item.type}]`, item.name);
            }
        }
        for (const recorded of archiveVars) {
            const match = /^(.*) \[[^\]]+\]$/.exec(recorded);
            const bare = match ? match[1] : recorded;
            if (!knownKeys.has(recorded)) knownKeys.set(recorded, bare);
            if (!knownKeys.has(bare)) knownKeys.set(bare, bare);
        }
        for (const rawName of variables) {
            const trimmed = rawName.trim();
            if (knownKeys.size) {
                const mapped = knownKeys.get(trimmed);
                if (!mapped) {
                    throw Object.assign(new Error(`Chart series not found: ${trimmed}`), {
                        code: "CSV_SERIES_NOT_FOUND",
                        details: { missing: [trimmed] }
                    });
                }
                if (!resolvedNames.includes(mapped)) resolvedNames.push(mapped);
            } else {
                const match = /^(.*) \[[^\]]+\]$/.exec(trimmed);
                const bare = match ? match[1] : trimmed;
                if (!resolvedNames.includes(bare)) resolvedNames.push(bare);
            }
        }
        if (entry.archiveOnly) {
            // Headless sampling only feeds the archive. Reuse the same series identities and worker index as a panel.
            const archive = this.host._samplingArchive;
            const { dataPath, cutoff, generation } = await archive.historySource(scope);
            check();
            const items = configuredItems;
            if (!cutoff || !items?.length)
                throw Object.assign(new Error("No archived chart series"), { code: "HISTORY_NOT_RECORDED" });
            await this.host._chartHistory.request("configure", [scope, items, generation, { reuseIfUnchanged: true }]);
            await this.host._chartHistory.request("archiveProgress", [
                { dataPath, bytes: cutoff, limited: archive.limitReached || !!archive.failed }
            ]);
            check();
        } else this.host._historyFeed.flushAppend(entry);
        const fftOptions = {
            ...(removeDc !== undefined ? { removeDc } : {}),
            ...(window !== undefined ? { window } : {}),
            ...(fftSize !== undefined ? { fftSize } : {})
        };
        const result = await this.host._chartHistory.request("agentFft", [
            scope,
            resolvedNames,
            { min: resolvedFrom, max: resolvedTo },
            fftOptions
        ]);
        check();
        if (!result.series?.length && resolvedNames.length) {
            throw Object.assign(new Error(`Chart series not found: ${variables.join(", ")}`), {
                code: "CSV_SERIES_NOT_FOUND",
                details: { missing: variables }
            });
        }
        return { panelId: entry.panelId, ...result };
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
            if (added.length) await this.host._saveWatchList(key, current.concat(added));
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
        const { elfResult, plan, compositePlan, variableErrors, failedIndices } = agentPlans.readPlan(
            params,
            () => this.host.readElfSymbols(),
            layoutErrors
        );
        // Merges the actual reads of scalar and composite variables: each composite is read once by base address
        // (deduplicated by name) and navigated per path while decoding, so one struct is not read repeatedly.
        const readItems = [];
        const seenRead = new Set();
        const requestMetaByKey = new Map();
        for (const item of plan) {
            requestMetaByKey.set(item.name, { requestedName: item.requestedName, index: item.requestIndex });
            if (!seenRead.has(item.name)) {
                seenRead.add(item.name);
                readItems.push({ name: item.name, address: item.address, size: item.size });
            }
        }
        for (const comp of compositePlan) {
            requestMetaByKey.set(comp.requestedName, { requestedName: comp.requestedName, index: comp.requestIndex });
            if (!seenRead.has(comp.name)) {
                seenRead.add(comp.name);
                readItems.push(
                    comp.runtimeLayout ? { ...comp } : { name: comp.name, address: comp.address, size: comp.size }
                );
            }
        }

        return this.withProbe(
            async ({ session, source, temporary, rttYielded }) => {
                if (temporary && syncStatus)
                    this._postSampling(true, "live.agentSampling", { current: 0, total: count });
                const result = [];
                const summary = count > 1 && params.summaryOnly === true ? new Map() : null;
                const runtimeErrorsByKey = new Map();
                const runtimeSuccessKeys = new Set();
                let completed = 0,
                    lastTimestamp = null;
                const effectiveIntervalMs = intervalMs;
                const run = { temporary, cancelled: false, wake: null };
                (this._sampleRuns ??= new Set()).add(run);
                const offAbort = context?.onAbort?.(() => {
                    run.cancelled = true;
                    run.wake?.();
                    if (temporary) void this.stopReadIfRunning();
                });
                const assertRunning = () => {
                    if ((temporary && !this.readRunning) || run.cancelled)
                        throw Object.assign(new Error("Agent sampling was cancelled by the user"), {
                            code: "AGENT_READ_CANCELLED"
                        });
                };
                try {
                    for (let index = 0; index < count; index++) {
                        assertRunning();
                        const sampleStart = this.clock.monotonicMs();
                        const samples = await session.readOnce(
                            this.host._sampling.runtimeReadRanges(readItems, elfResult)
                        );
                        assertRunning();
                        const sample = agentPlans.decodeSample(plan, samples, compositePlan);
                        completed++;
                        lastTimestamp = sample.timestamp;
                        for (const [name, entry] of Object.entries(sample.values)) {
                            if (entry?.diagnostic) {
                                runtimeErrorsByKey.set(name, entry.diagnostic);
                            } else {
                                runtimeSuccessKeys.add(name);
                            }
                            if (summary) {
                                if (!summary.has(name)) summary.set(name, newSummary());
                                const stats = summary.get(name);
                                if (entry.diagnostic) {
                                    stats.errors = (stats.errors || 0) + 1;
                                    stats.lastDiagnostic = entry.diagnostic;
                                } else if (entry.type === "composite") stats.nonNumeric++;
                                else
                                    addValue(
                                        stats,
                                        entry.type === "u64" || entry.type === "i64" || entry.valueText === "-0"
                                            ? (entry.valueText ?? entry.value)
                                            : entry.value
                                    );
                            }
                        }
                        if (!summary) result.push(sample);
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
                        completedSamples: completed,
                        requestedSamples: count,
                        intervalMs,
                        source,
                        lastSampleTimestamp: lastTimestamp
                    };
                    throw error;
                } finally {
                    offAbort?.();
                    this._sampleRuns.delete(run);
                }
                const requestedCount = Array.isArray(params.variables) ? params.variables.length : 0;
                const combinedErrors = [...variableErrors];
                const combinedFailed = new Set(failedIndices);
                for (const [key, diagnostic] of runtimeErrorsByKey) {
                    if (runtimeSuccessKeys.has(key)) continue;
                    const meta = requestMetaByKey.get(key);
                    const reqName = meta?.requestedName || key;
                    combinedErrors.push({
                        requestedName: reqName,
                        error: {
                            code: diagnostic.code || "LIVE_MEMORY_UNAVAILABLE",
                            message: diagnostic.message || "Variable read failed",
                            ...(diagnostic.reason ? { details: { reason: diagnostic.reason } } : {})
                        }
                    });
                    if (Number.isInteger(meta?.index)) combinedFailed.add(meta.index);
                }
                const allFailedIndices = [...combinedFailed].sort((a, b) => a - b);
                const failedCount = combinedErrors.length;
                const succeededCount = Math.max(0, requestedCount - failedCount);
                return {
                    source,
                    elf: elfResult.elf,
                    ...(rttYielded ? { rttYielded: true } : {}),
                    ...this.host._writes.firmwareConsistency(elfResult),
                    ...(summary
                        ? { summary: Object.fromEntries(summary), completedSamples: completed, lastTimestamp }
                        : params.compact === true
                          ? agentPlans.sampleRows(result)
                          : { samples: result }),
                    ...(failedCount
                        ? {
                              status: succeededCount > 0 ? "partial" : "error",
                              partial: succeededCount > 0,
                              succeeded: succeededCount,
                              failed: failedCount,
                              failedIndices: allFailedIndices,
                              variableErrors: combinedErrors
                          }
                        : {})
                };
            },
            { syncStatus, total: count, allowPausedDebugRead: true, elf: elfResult.elf }
        );
    }
    async _selectExistingProbeSession(options) {
        let session =
            this.host._sampling.running &&
            !this.host._sampling.session?.stopped &&
            (!options.peripheralAccess || this.host._sampling.intent)
                ? this.host._sampling.session
                : null;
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
                const managedBackend = managed.options?.backendId || this._router().activeBackend().id;
                source = `debug-running-${managedBackend}`;
            }
        }
        if (!session && options.peripheralAccess)
            throw Object.assign(new Error("Start sampling or debugging before accessing peripheral registers"), {
                code: "PERIPHERAL_SAMPLING_REQUIRED"
            });
        let operationLease = null;
        let reserved = false;
        let temporary = false;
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
        return { session, managed, source, operationLease, reserved, temporary };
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
        const liveDeadline = this.clock.now() + 7000;
        while (this.host._sampling.starting && this.clock.now() < liveDeadline) {
            await new Promise((resolve) => this.clock.schedule(resolve, 25));
        }
        if (this.host._debugBridge.replBusy)
            throw Object.assign(new Error("Wait for the GDB console command before inspecting memory"), {
                code: "DEBUG_CONTROL_BUSY"
            });
        if (this.host._sampling.closing || this.host._sampling.exitUnconfirmed)
            throw Object.assign(new Error("The previous probe connection has not closed"), {
                code: "PROBE_EXIT_UNCONFIRMED"
            });

        let startFallback = null;
        let activeRoute = null;
        let adoptedOverlay = null;
        let rttYielded = false;
        let checkRoute = () => {};
        let { session, managed, source, operationLease, reserved, temporary } =
            await this._selectExistingProbeSession(options);
        if (!session) {
            const router = this._router();
            const resolved = router.requireOperation("sampling", { allowOverlay: false });
            checkRoute = () => router.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
            if (this.readRunning)
                throw Object.assign(new Error("Another Agent variable read is in progress"), {
                    code: "AGENT_READ_BUSY"
                });
            if (
                this.host._downloadRunning ||
                this.host._chipInfoRunning ||
                this.host.debugLaunch.starting ||
                this.host.debugLaunch.liveSession() ||
                this.host.debugLaunch.managedServer ||
                this.host._debugBridge?.hasAnySession
            ) {
                throw Object.assign(new Error("The debug probe is busy with another operation"), {
                    code: "PROBE_BUSY",
                    details: {
                        activeOperation:
                            this.host.debugLaunch.starting ||
                            this.host.debugLaunch.liveSession() ||
                            this.host.debugLaunch.managedServer ||
                            this.host._debugBridge?.hasAnySession
                                ? "debug"
                                : "probe",
                        debugState: this.host._debugBridge.agentStatus().state
                    }
                });
            }
            this.host._probeCoordinator?.assertAvailable?.("agentRead", ["rtt"]);
            const rttStatus = this.host._rtt?.status?.();
            if (
                rttStatus?.state === "running" &&
                rttStatus?.source === "own-session" &&
                this.host._rttTerminals?.agentSettings?.()?.recording?.enabled === true
            ) {
                throw Object.assign(
                    new Error(
                        "RTT recording is active on its own probe session; stop RTT recording before running variables_read, or attach through active sampling/debugging"
                    ),
                    {
                        code: "PROBE_BUSY",
                        activeOperation: "rtt",
                        details: { activeOperation: "rtt", requestedOperation: "agentRead", recording: true }
                    }
                );
            }
            // An RTT-owned session is not shared; it gives way and comes back once this read ends.
            const yielded = await this.host._rtt?.yieldOwnSession("agentRead");
            if (yielded === true) rttYielded = true;
            operationLease = this.host._probeCoordinator.acquire("agentRead");
            if (this.host._probeCoordinator._idleClosing) await this.host._probeCoordinator.waitForIdleRelease();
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
                        const policy = sessionPolicyFor(session);
                        if (
                            policy.recordConnectionSuccess === true &&
                            session?.capabilities?.recordConnectionSuccess !== false &&
                            session?.options?.recordConnectionSuccess !== false &&
                            !operationLease.released &&
                            this.readSession === session
                        )
                            void this.host._probeConnectionService.recordSuccess(session.options);
                    }
                };
                const adaptiveAdapterSpeed = total > 1 ? "agent" : false;
                router.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
                const preparedOptions = await resolved.facet.prepareOptions({
                    host: this.host,
                    interactive: false,
                    adaptiveAdapterSpeed,
                    intervalMs: 10000,
                    fallbackIntervalMs: 10000,
                    deferTclPort: resolved.facet.deferTemporaryTclPort === true,
                    assertActive
                });
                assertActive();
                router.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
                const probeOptions = { ...preparedOptions, backendId: resolved.backend.id };
                const adopted =
                    typeof router.tryAdoptPreparedTemporarySampling === "function"
                        ? await router.tryAdoptPreparedTemporarySampling(resolved.backend, probeOptions, {
                              assertActive,
                              clock: this.clock,
                              requireWrite: !!options.requireWrite
                          })
                        : null;
                assertActive();
                router.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
                const createPrimarySession = async (baseOptions, fromOverlay) => {
                    const finalOptions =
                        typeof resolved.facet.finalizeTemporaryOptions === "function"
                            ? await resolved.facet.finalizeTemporaryOptions(baseOptions, {
                                  host: this.host,
                                  fromOverlay,
                                  assertActive
                              })
                            : baseOptions;
                    assertActive();
                    router.assertOperationCurrent(resolved, "sampling", { allowOverlay: false });
                    if (options.elf) assertSessionElfMatches({ options: finalOptions }, options.elf);
                    return resolved.facet.createSession(finalOptions, sessionHandlers, this._ManagedOpenOcdSession);
                };
                if (adopted?.options) {
                    adoptedOverlay = adopted;
                    activeRoute = adopted;
                    startFallback = () => createPrimarySession(adopted.fallbackConnection || probeOptions, true);
                    const factory = adopted.facet.createTemporarySession || adopted.facet.createSession;
                    session = factory.call(adopted.facet, adopted.options, sessionHandlers);
                } else {
                    activeRoute = resolved;
                    session = await createPrimarySession(probeOptions, false);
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
            if (temporary) checkRoute();
            if (temporary && (operationLease.released || this.readCancelled || this.readSession !== session))
                throw Object.assign(new Error("Agent variable read was cancelled"), { code: "AGENT_READ_CANCELLED" });
        };
        const ensureStarted = async () => {
            assertActive();
            if (!started) {
                try {
                    await session.start();
                    activeRoute?.facet?.validateTemporarySession?.(session, {
                        requireWrite: !!options.requireWrite
                    });
                } catch (error) {
                    activeRoute?.facet?.onTemporaryStartError?.(error);
                    if (!startFallback || !adoptedOverlay?.isFallbackError?.(error)) throw error;
                    await this._confirmExit(session);
                    assertActive();
                    session = this.readSession = await startFallback();
                    activeRoute = null;
                    adoptedOverlay = null;
                    await session.start();
                }
                started = true;
            }
            assertActive();
        };
        try {
            if (temporary) {
                if (syncStatus) this._postSampling(true, "live.agentStarting", { total });
                if (!(options.deferStart || options.deferOpenOcd) || activeRoute?.facet?.startBeforeDefer === true)
                    await ensureStarted();
            }
            if (options.elf) assertSessionElfMatches(managed || session, options.elf);
            const result = await handler({ session, source, temporary, ensureStarted, rttYielded });
            if (
                temporary &&
                options.holdWriteConfirmation &&
                activeRoute?.facet?.retainForWriteConfirmation?.(session) === true
            ) {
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
            ...(result.rttYielded ? { rttYielded: true } : {}),
            firmwareConsistency: result.firmwareConsistency,
            ...(result.warnings ? { warnings: result.warnings } : {}),
            ...result.samples[0],
            ...(result.variableErrors
                ? {
                      status: result.status,
                      partial: result.partial,
                      succeeded: result.succeeded,
                      failed: result.failed,
                      failedIndices: result.failedIndices,
                      variableErrors: result.variableErrors
                  }
                : {})
        };
    }
    async sampleVariables(params, _syncStatus = true, context = null) {
        const count = validation.clampInteger(params.count, 10, 2, 1000);
        const intervalMs = validation.clampInteger(params.intervalMs, 200, 5, 60000);
        return this._runSamples(params, count, intervalMs, true, context);
    }
    // Reads and decodes the Cortex-M fault registers; shares the _chipInfoRunning lock with chip.read (only one
    // one-shot OpenOCD process at a time), or reads SCB/CPU registers directly via DAP when paused in debug.
    async readFault() {
        const busy = (key, code, activeOperation) => {
            throw Object.assign(new Error(this.host._t(key)), {
                i18nKey: key,
                code,
                ...(activeOperation
                    ? { activeOperation, details: { activeOperation, requestedOperation: "faultRead" } }
                    : {})
            });
        };
        const bridge = this.host._debugBridge;
        const debugActive = Boolean(
            this.host.debugLaunch.starting ||
            this.host.debugLaunch.liveSession() ||
            this.host.debugLaunch.managedServer ||
            bridge?.hasAnySession
        );
        if (debugActive) {
            if (
                !this.host.debugLaunch.starting &&
                bridge?.paused &&
                !bridge.conflict &&
                !bridge.transitionKind &&
                !bridge.writing &&
                !bridge.replBusy &&
                bridge.activeSession?.type === "emberprobe"
            ) {
                const { readPausedDebugFault } = require("./faultService");
                return readPausedDebugFault(bridge, {
                    faultService: this.host._faultService,
                    elfService: this.host._elfService,
                    functionsProvider: () => this.host.readElfSymbols?.().functions || []
                });
            }
            busy("chip.busyDebug", "PROBE_BUSY", "debug");
        }
        const router = this._router();
        const faultResolved = router.requireOperation("faultRead");
        if (this.host._chipInfoRunning) busy("chip.reading", "CHIP_READ_RUNNING");
        if (this.host._downloadRunning) busy("chip.busyDownload", "PROBE_BUSY", "download");
        if (this.host._sampling.running) busy("chip.busyLive", "PROBE_BUSY", "liveWatch");
        if (this.readRunning) busy("chip.busyAgent", "PROBE_BUSY", "agentRead");
        this.host._probeCoordinator?.assertAvailable("chipInfo", ["rtt"]);
        const elfLoad = this.host._elfService.load().catch(() => null);
        await faultResolved.facet.validateConfig?.();
        await this.host._rtt?.yieldOwnSession("chipInfo");
        const lease = this.host._probeCoordinator.acquire("chipInfo");
        this.host._chipInfoLease = lease;
        let exitUnconfirmed = false;
        try {
            const { cwd } = this.host._commandContext();
            await elfLoad;
            router.assertOperationCurrent(faultResolved, "faultRead");
            const assertLease = () => {
                if (lease.released)
                    busy("chip.busyAgent", "PROBE_BUSY", this.host._probeCoordinator.firstActive() || "agentRead");
                router.assertOperationCurrent(faultResolved, "faultRead");
            };
            return await faultResolved.facet.read(
                { cwd, prepareFromWorkspace: true, assertLease },
                () => this.host.readElfSymbols().functions || []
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
