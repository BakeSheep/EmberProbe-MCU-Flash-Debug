"use strict";
const { frontendConfiguration } = require("./services/frontendSettings");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const openocdRunner = require("./openocdRunner");
const openocdChecker = require("./openocdChecker");
const elfSymbols = require("./elfSymbols");
const dwarf = require("./dwarf");
const chipInfo = require("./chipInfo");
const faultInfo = require("./faultInfo");
const validation = require("./validation");
const { watchWriteBinding } = require("./webview/sidebar/watchWrites");
const { AgentBridge } = require("./agentBridge");
const { WriteAuthorization } = require("./writeAuthorization");
const { PeripheralWriteAuthorization } = require("./peripheralWriteAuthorization");
const { FlashAuthorization } = require("./flashAuthorization");
const { RttInputAuthorization } = require("./rttInputAuthorization");
const { ProbeCoordinator } = require("./probeCoordinator");
const { CACHE_KEYS } = require("./cacheKeys");
const { inspectElf } = require("./elfFile");
const { isBuildBeforeFlashEnabled } = require("./services/preFlashBuild");
const { SOURCE_KEY: MEMORY_ANALYSIS_SOURCE_KEY } = require("./services/memoryAnalysisController");
const { ExternalDebugService } = require("./services/externalDebugService");
const { CubeMxService } = require("./services/cubemxService");
const { CubeMxConfiguration } = require("./services/cubemxConfiguration");
const { CubeMxFirmware } = require("./services/cubemxFirmware");
const { ConfigurationStore } = require("./services/configurationStore");
const { FlashService } = require("./services/flashService");
const { NativeFlashService } = require("./services/nativeFlashService");
const { FirmwareRecord } = require("./services/firmwareRecord");
const { AgentFlashService } = require("./services/agentFlashService");
const { FaultService } = require("./services/faultService");
const { AgentService } = require("./services/agentService");
const { AgentPermissions } = require("./services/agentPermissions");
const { createAgentRoutes } = require("./services/agentRoutes");
const { ElfService } = require("./services/elfService");
const { OpenOcdStatusService } = require("./services/openocdStatusService");
const { LegacySkillsCleanup } = require("./services/legacySkillsCleanup");
const { ExtensionUpdates } = require("./services/extensionUpdates");
const { BridgeRegistry, cleanupStaleEntries } = require("./services/bridgeRegistry");
const { McpRegistration } = require("./services/mcpRegistration");
const { ChipInfoService } = require("./services/chipInfoService");
const { ProbeConnectionService } = require("./services/probeConnectionService");
const { ProbeDriverService } = require("./services/probeDriverService");
const { toUiError } = require("./services/errorEnvelope");
const { LiveWatchService, writableRamSectionRanges } = require("./services/liveWatchService");
const { RuntimeSampleHold } = require("./services/runtimeSampleHold");
const { PointerSymbolizer } = require("./services/pointerSymbolizer");
const { WatchListStore } = require("./services/watchListStore");
const { SamplingCoordinator } = require("./services/samplingCoordinator");
const { DebugSessionBridge } = require("./services/debugSessionBridge");
const { SvdManager } = require("./services/svdManager");
const { PeripheralAccessService, peripheralConfigurationKey } = require("./services/peripheralAccessService");
const { assertWriteIdentity } = require("./hardware/probeConnection");
const { observedTargetIdentity } = require("./chip/targetIdentity");
const { SvdPeripheralService } = require("./services/svdPeripheralService");
const { PeripheralViewService } = require("./services/peripheralViewService");
const { RtosViewService } = require("./services/rtosViewService");
const { DebugControlService } = require("./services/debugControlService");
const { SidebarDataBreakpoints } = require("./services/sidebarDataBreakpoints");
const { SamplingArchive, cleanupStaleSamplingArchives } = require("./services/samplingArchive");
const { compactSamplingArchive } = require("./services/samplingArchiveCompaction");
const { ChartHistoryService } = require("./services/chartHistoryService");
const { RttController } = require("./services/rttController");
const { RttTerminalService } = require("./services/rttTerminalService");
const { NativeSamplingService } = require("./services/nativeSamplingService");
const { SamplingConfiguration } = require("./services/samplingConfiguration");
const { DeploymentController } = require("./services/deploymentController");
const { createDefaultBackendRegistry, BackendRouter } = require("./backends");

function activeOperationNames(host, probeCoordinator, debugBridge) {
    const active = [];
    const snapshot = probeCoordinator?.snapshot?.() || {};
    for (const [name, busy] of Object.entries(snapshot)) {
        if (busy) active.push(name);
    }
    if (
        debugBridge?.hasAnySession ||
        host._debugLaunchController?.managedServer ||
        host._debugLaunchController?.commandPending
    ) {
        if (!active.includes("debug")) active.push("debug");
    }
    if (host._rttController?.requiresSharedSampling?.()) {
        if (!active.includes("rtt")) active.push("rtt");
    }
    if (host._agentOperations?.readSession) {
        if (!active.includes("agentRead")) active.push("agentRead");
    }
    return active;
}

function createRttController(host, vscode, ManagedOpenOcdSession) {
    return new RttController(host, {
        vscode,
        ManagedOpenOcdSession,
        resolveDefmtHelper: () => host._nativeSamplingService.resolveExecutable(host._configurationStore.snapshot()),
        onStatus: (status) => host._rttTerminals.onStatus(status),
        onBeforeStop: () => host._rttTerminalController?.flush(),
        onData: (channel) => host._rttTerminalController?.dataArrived(channel),
        onAutoStart: () => void host._rttTerminals.startAutoCommand()
    });
}

function createRttTerminals(host, vscode) {
    return new RttTerminalService({
        vscode,
        controller: () => host._rtt,
        panel: () => host.rttPanel,
        t: (key, params) => host._t(key, params),
        settings: () => {
            const config = frontendConfiguration(vscode);
            const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            const directory = config.get("rtt.logFile.directory", "") || root;
            const resolved =
                directory && (path.isAbsolute(directory) ? directory : root && path.resolve(root, directory));
            const logEnabled = config.get("rtt.logFile.enabled", false) === true;
            const logRaw = config.get("rtt.logFile.raw", false) === true;
            return {
                channels: config.get("rtt.channels", [0]),
                timestamps: config.get("rtt.timestamps", false),
                logEnabled,
                logDirectory: resolved || "",
                logFile: logEnabled && resolved ? path.join(resolved, logRaw ? "rtt.bin" : "rtt.log") : "",
                logRaw,
                virtualTerminals: config.get("rtt.virtualTerminals", true),
                inputMode: config.get("rtt.input.mode", "line"),
                inputLineEnding: config.get("rtt.input.lineEnding", "lf"),
                logMaxBytes: config.get("rtt.logFile.maxBytes", 8 * 1024 * 1024),
                stripAnsi: config.get("rtt.logFile.stripAnsi", true)
            };
        },
        post: (message) => host._webviewView?.webview.postMessage(message),
        onNotice: (notice, id = "rtt") => host._notices.notify("rtt", id, notice),
        clearNotice: (id = "rtt") => host._notices.clear("rtt", id)
    });
}

// Probe ownership, the external GDB server hold, J-Link driver and connection resolution, and chip reads.
function createProbeServices(host, context, vscode) {
    const probeCoordinator = new ProbeCoordinator(() => {
        host._postProbeOperationStatus();
        host._rttController?.onProbeChanged();
    });
    const externalDebug = new ExternalDebugService({
        state: context.workspaceState,
        coordinator: probeCoordinator,
        settings: (folder) => frontendConfiguration(vscode, vscode.Uri.file(folder))
    });
    void externalDebug.releaseIfDisabled().catch(console.error);
    const probeDriverService = new ProbeDriverService({
        extensionPath: context.extensionPath,
        verifyReady: async (connection) => {
            const driverFacet = host._backendRouter?.resolveFacet?.("driver", { allowOverlay: false })?.facet;
            if (!driverFacet?.verifyReady) {
                throw Object.assign(new Error("USB driver verification is not supported by the active backend"), {
                    code: "BACKEND_UNSUPPORTED"
                });
            }
            await driverFacet.verifyReady(connection);
        },
        onStatus: (status) => host._connectedProbes.notifyDriverStatus(status),
        log: (message) => {
            console.log(message);
            if (host._chipOutput) host._chipOutput.appendLine(message);
        }
    });
    const probeConnectionService = new ProbeConnectionService({
        getConfig: () => host._configurationStore.snapshot(),
        getSuccessfulConnection: () => host._connectedProbes.selection().get(),
        saveSuccessfulConnection: (value) =>
            value === undefined
                ? host._connectedProbes.selection().clear()
                : host._connectedProbes.selection().set(value),
        onResolved: (connection) => {
            host._resolvedProbeConnection = connection;
            host.updateView();
        },
        driverService: probeDriverService,
        identifyTarget: (request) => {
            const discovery = host._backendRouter?.activeBackend?.()?.facets?.discovery;
            if (typeof discovery?.readTargetIdentity === "function") return discovery.readTargetIdentity(request);
            return host._probeConnectionService.readTargetIdentity(request);
        },
        onTargetStateChanged: () =>
            host._connectedProbes
                .refresh()
                .catch((error) => console.error("Probe list refresh failed:", error.message)),
        onDriverUnsupported: (error) => host._connectedProbes.showDriverWarning(error.details || {}),
        beforePrepare: () => host._connectedProbes.assertDriverIdle(),
        onSelectionRequired: () => host._connectedProbes.reveal(),
        getBackendRouter: () => host._backendRouter
    });
    const chipInfoService = new ChipInfoService({
        vscode,
        context,
        cacheKeys: CACHE_KEYS,
        chipInfo,
        nativeBackend: () => host._backendRouter?.activeBackend?.()?.facets?.chipInfo?.usesNativeReadFlow === true,
        nativeSettings: () => JSON.stringify(host._samplingConfiguration.chipChoiceSettings()),
        nativeSessionCurrent: (session) => host._nativeSamplingService.isCurrent(session.options),
        nativeSession: () => {
            const samplingSession =
                host._sampling.closing || host._sampling.exitUnconfirmed || host._sampling.starting
                    ? null
                    : host._sampling.session;
            return [host.debugLaunch.managedServer, samplingSession, host._rtt?.currentNativeSession()].find(
                (session) => {
                    const id = session?.options?.backendId || session?.backendId || session?.options?.samplingBackend;
                    return (
                        Boolean(id && host._backendRouter?.getBackend?.(id)?.facets?.chipInfo?.usesNativeReadFlow) &&
                        !session.stopped
                    );
                }
            );
        },
        nativeRead: (cwd) => host._nativeSamplingService.readChip(cwd),
        coordinator: probeCoordinator,
        t: (key, params) => host._t(key, params),
        resolveExecutable: (executable) => host._resolveOpenOcdPath(executable),
        prepareConnection: (options, interactive) => host._probeConnectionService.prepare(options, interactive),
        resolveProbe: () => host._probeConnectionService.resolveProbe(),
        recordSuccess: (connection) => host._probeConnectionService.recordSuccess(connection),
        commandContext: () => host._commandContext(),
        onPost: (message) => host._webviewView?.webview.postMessage(message),
        onDiagnostics: (diag, info) => host._writeChipDiagnostics(diag, info),
        isDebugActive: () =>
            Boolean(
                host._debugBridge?.hasAnySession ||
                host.debugLaunch.starting ||
                host.debugLaunch.liveSession() ||
                host.debugLaunch.managedServer ||
                probeCoordinator.isActive("debugServer")
            ),
        yieldRtt: (operation) => host._rtt?.yieldOwnSession(operation),
        getBackendRouter: () => host._backendRouter
    });
    return { probeCoordinator, externalDebug, probeDriverService, probeConnectionService, chipInfoService };
}

// Watch lists, sample decoding, the debug-session sampling bridge, the sampling archive and the chart history.
function createSamplingServices(host, context, vscode) {
    const liveWatchService = new LiveWatchService(
        elfSymbols,
        // Pointer offsets into structs resolve to member paths once the target layout is loaded.
        new PointerSymbolizer(null, { requestLayout: (name) => host._elfService?.layout(name) })
    );
    const watchLists = new WatchListStore({
        state: context.workspaceState,
        serialize: (items) => host._watchIdentities(items),
        normalize: (items, symbols, key, fromStorage = false) => {
            // Current name -> persisted name, for items whose CU-qualified identity changed.
            const renamed = new Map();
            const changes = host._elfView.watchNameChanges;
            const normalized = validation.normalizeWatchList(items, symbols, {
                allowDynamicLeaf: key === CACHE_KEYS.sidebarWatchList || key === CACHE_KEYS.sidebarWriteList,
                migrateLegacyRuntimePaths: fromStorage && key !== CACHE_KEYS.sidebarWriteList,
                onRename: (from, to) => {
                    renamed.set(to, from);
                    changes?.renamed.set(from, to);
                },
                onAmbiguous: (name, candidates) => changes?.ambiguous.set(name, candidates)
            });
            if (key !== CACHE_KEYS.sidebarWriteList) return normalized;
            const resolved = new Map(normalized.map((item) => [item.name, item]));
            const currentNames = new Map([...renamed].map(([to, from]) => [from, to]));
            const bases = new Set(symbols.map((symbol) => symbol.name));
            const seen = new Set();
            return items.flatMap((previous) => {
                const { min, max, value, fromWatch } = previous || {};
                const name = currentNames.get(previous?.name) || previous?.name;
                if (seen.has(name)) return [];
                const item = resolved.get(name);
                const binding = fromWatch === true && watchWriteBinding(previous.writeBinding);
                // A bound card can outlive an ambiguous runtime type, such as an inactive
                // variant alternative. Keep its identity and let fresh samples gate it.
                if (!item && !(binding && bases.has(elfSymbols.parseMemberPath(name)?.base))) return [];
                seen.add(name);
                return [
                    {
                        ...item,
                        name,
                        min,
                        max,
                        value,
                        ...(fromWatch === true ? { fromWatch: true } : {}),
                        ...(binding ? { type: binding.type, writeBinding: binding } : {})
                    }
                ];
            });
        },
        symbols: () => host.readElfSymbols().symbols,
        onChanged: () => host._sampling.invalidateConsumerTypes(),
        onError: (error) => console.error("Watch list unavailable:", error.message)
    });
    const debugBridge = new DebugSessionBridge({
        getReadPlan: () => host._sampling.activeReadPlan(),
        getRamSectionRanges: () => writableRamSectionRanges(host.readElfSymbols().memory?.sections),
        onSamples: (samples, t) => host._sampling.handleRawSamples(samples, t),
        onStatus: (status) => {
            host._syncDebugSampleContext();
            host._sidebarDataBreakpoints?.changed();
            host._postProbeOperationStatus();
            const sampling = host._sampling;
            host._postConsumerStatuses(sampling.nativeElfMatches() ? status : sampling.status(), !!status.error);
            host._postPeripheralDebugStatus();
        },
        onError: (error) => host._postLive({ type: "liveError", ...toUiError(error) }),
        onTargetState: (event) => host.debugLaunch.handleTargetState(event),
        beforePausedRead: () => host._writes.quiesceRuntimeRead()
    });
    const archiveLimitMiB = validation.clampInteger(
        frontendConfiguration(vscode).get("samplingArchiveMaxMiB", 4096),
        4096,
        64,
        102400
    );
    cleanupStaleSamplingArchives(context.globalStorageUri.fsPath);
    const samplingArchive = new SamplingArchive({
        rootDir: path.join(
            context.globalStorageUri.fsPath,
            `sampling-history-${process.pid}-${crypto.randomBytes(6).toString("hex")}`
        ),
        maxBytes: archiveLimitMiB * 1024 * 1024,
        compactArchive: (request) =>
            host._chartHistory && !host._chartHistory.failed
                ? host._chartHistory.compactArchive(request)
                : compactSamplingArchive(request),
        onWritten: (bytes) =>
            host._chartHistory?.archiveProgress({
                dataPath: host._samplingArchive.dataPath,
                bytes,
                limited: host._samplingArchive.limitReached || !!host._samplingArchive.failed
            }),
        onBackpressure: (paused) => host._sampling.setArchiveBackpressure(paused),
        onError: (error) => {
            host._chartHistory?.archiveProgress(
                { dataPath: host._samplingArchive.dataPath, bytes: host._samplingArchive.indexedBytes, limited: true },
                true
            );
            host._sampling.stop();
            host._postLive({ type: "liveError", ...toUiError(error) });
        }
    });
    const chartHistoryMiB = validation.clampInteger(
        frontendConfiguration(vscode).get("chartHistoryMaxMiB", 512),
        512,
        64,
        4096
    );
    const chartHistory = new ChartHistoryService({
        workerPath: path.join(__dirname, "chartHistoryWorker.js"),
        maxBytes: chartHistoryMiB * 1024 * 1024,
        onUpdated: (message) => {
            if (message.limited) host._historyFeed.warnLimited();
            for (const entry of host._livePanels.values())
                if (host._debugSamplingScope(entry.watchKey) === message.scope && entry.ready)
                    entry.post({ ...message, type: "chartHistoryStatus", historyRevision: entry.historyRevision || 0 });
        },
        onError: (error) => host._historyFeed.handleError(error)
    });
    return { liveWatchService, watchLists, debugBridge, samplingArchive, chartHistory };
}

// Workspace configuration, CubeMX, ELF, SVD, and OpenOCD status.
function createWorkspaceServices(host, context, vscode, fullAccess, agentAuthorizationPolicy) {
    const configurationStore = new ConfigurationStore({
        vscode,
        context,
        cacheKeys: CACHE_KEYS,
        cleanPath: validation.cleanWindowsPath,
        isSafeCfg: openocdRunner.isSafeCfg,
        t: (key) => host._t(key),
        fullAccess,
        getBackendRouter: () => host._backendRouter,
        getBackendRegistry: () => host._backendRegistry,
        getMaxFrequencyHz: () => host._sampling?._samplingLimits?.().maxFrequencyHz,
        beforeChange: (values) => {
            if (values.reset && require("./services/preFlashBuild").isBuildRunning(host))
                throw Object.assign(new Error("A build is already running"), { code: "PROBE_CONFIGURATION_BUSY" });
            host._assertConnectionEditable(values);
        },
        onChanged: async (changes) => {
            if (changes?.reset) {
                host._chipInfoService?.clear?.();
                host._chipOutput?.clear?.();
                await host._connectedProbes?.clearWorkspaceState?.();
                await host._svdManager?.clearWorkspaceBindings?.();
                host._svdPeripheralService?.cache?.clear?.();
                await host._firmwareRecord?.forget?.();
                if (host._memoryAnalysisController) await host._memoryAnalysisController.resetWorkspace();
                else if (context.workspaceState.get(MEMORY_ANALYSIS_SOURCE_KEY) !== undefined)
                    await context.workspaceState.update(MEMORY_ANALYSIS_SOURCE_KEY, undefined);
                await host._deploymentController?.clearWorkspaceState?.();
                await host._sampling?.resetWorkspaceOptions?.();
                host._notices?.clearAll?.();
            }
            if (changes?.reset || Object.hasOwn(changes || {}, "iocPath")) await host._agentService?.refreshDiscovery();
            const connectionKeys = new Set([
                "debugger",
                "mcu",
                "openocdPath",
                "transport",
                "probeSerial",
                "adapterSpeedKhz",
                "cmsisDapQuirk",
                "dapPowerDownOnExit",
                "openocdFlashPreset",
                ...(host._backendRegistry?.allSettingKeys?.() || [])
            ]);
            connectionKeys.delete("samplingAdapterSpeedKhz");
            const changedKeys = changes ? Object.keys(changes) : [];
            const samplingSpeedChanged = changedKeys.includes("samplingAdapterSpeedKhz");
            const connectionChanged =
                !changes || changes.reset === true || changedKeys.some((key) => connectionKeys.has(key));
            if (connectionChanged || samplingSpeedChanged) {
                host.connectionConfigurationChanged(samplingSpeedChanged, !connectionChanged);
            }
            try {
                await host._elfView.refreshBindings();
            } catch (error) {
                const elfChanged = !changes || Object.hasOwn(changes, "elf");
                const missingElf = error?.code === "ENOENT" || error?.code === "ELF_READ_FAILED";
                if (elfChanged || !missingElf) throw error;
            }
            await host.updateView?.();
            if (changes?.reset) {
                await host._deploymentController?.refresh?.();
                host._webviewView?.webview.postMessage({
                    type: "buildBeforeFlashStatus",
                    enabled: isBuildBeforeFlashEnabled(vscode)
                });
                host._rttTerminals?.postStatus?.();
                host._postPeripheralDebugStatus?.();
                host.samplingFrequencyConfigurationChanged?.();
                host.samplingArchiveConfigurationChanged?.();
                if (!host._samplingConfiguration || host._usesOpenOcdEnvironment?.())
                    host.refreshOpenOcdStatus?.(false);
                else host._openOcdStatusService?.suppress?.();
                if (!host._connectedProbes?.monitor && host._webviewView && host._sidebarReady) {
                    await host._connectedProbes
                        .refresh()
                        .catch((error) => console.error("Probe inventory check failed:", error.message));
                }
            }
            for (const entry of host._livePanels.values()) host._syncGraphTarget(entry);
        }
    });
    const cubemxFirmware = new CubeMxFirmware({
        vscode,
        context,
        changed: () => host.updateView(),
        t: (key) => host._t(key),
        notify: (notice) =>
            host._notices.notify(
                "config",
                "mcu-vscode.installCubeMxFirmware",
                notice.message ? { ...notice, key: undefined, titleKey: notice.key, text: notice.message } : notice
            )
    });
    const cubemxConfiguration = new CubeMxConfiguration({
        vscode,
        context,
        changed: () => {
            host._agentService?.refreshDiscovery().catch(console.error);
            return host.updateView();
        },
        t: (key) => host._t(key)
    });
    const cubemxService = new CubeMxService({
        fullAccess,
        policy: agentAuthorizationPolicy,
        storage: context.workspaceState,
        storageDir: context.globalStorageUri?.fsPath,
        config: () => host._configurationStore.snapshot(),
        roots: () => (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath)
    });
    const elfService = new ElfService({
        context,
        cacheKey: CACHE_KEYS.elfPath,
        fs,
        crypto,
        elfSymbols,
        dwarf,
        workerPath: path.join(__dirname, "elfWorker.js"),
        onChange: (phase, result, entries) => {
            host._liveWatchService.setElfResult(result, true);
            return host._elfView.onElfChange(phase, result, entries);
        },
        cleanPath: validation.cleanWindowsPath,
        t: (key, params) => host._t(key, params)
    });
    const openOcdStatusService = new OpenOcdStatusService({
        vscode,
        context,
        checker: openocdChecker,
        getLang: () => host._lang,
        onStatus: (status) => {
            const usesOpenOcd = host._backendRouter
                ? host._backendRouter.usesOpenOcdEnvironment()
                : host._samplingConfiguration?.status()?.usesOpenOcdEnvironment !== false;
            if (!usesOpenOcd) {
                if (status?.state === "hidden")
                    host._webviewView?.webview.postMessage({ type: "openocdStatus", state: "hidden" });
                return;
            }
            host._webviewView?.webview.postMessage({ type: "openocdStatus", ...status });
        }
    });
    const svdManager = new SvdManager({
        workerPath: path.join(__dirname, "svdWorker.js"),
        vscode,
        context,
        cacheKeys: CACHE_KEYS,
        t: (key, params) => host._t(key, params),
        fullAccess,
        getChipInfo: () => host._chipInfoService.info,
        notify: (notice) =>
            host._notices.notify(
                "config",
                "svd",
                notice.error ? { level: "error", titleKey: "notice.svdFailed", error: notice.error } : notice
            ),
        onStatus: (status) => {
            if (status.state !== "downloading" && status.state !== "validating" && status.state !== "cancelling") {
                host._sampling.peripheralsChanged();
                host._postPeripheralDebugStatus();
            }
            host._webviewView?.webview.postMessage({ type: "svdStatus", ...status });
        }
    });
    return {
        configurationStore,
        cubemxFirmware,
        cubemxConfiguration,
        cubemxService,
        elfService,
        openOcdStatusService,
        svdManager
    };
}

// Agent flashing, the Bridge with its instance registry, and the MCP server definition.
function createAgentServices(host, context, vscode, { probeCoordinator, flashAuthorization, nativeFlash }) {
    const agentFlashService = new AgentFlashService({
        getConfig: () => host._configurationStore.snapshot(),
        getSnapshot: () => host._configurationSnapshot(),
        getSelectedProbe: () => host._connectedProbes.selection().get(),
        listProbes: async (query = {}) => {
            const passive = await host._connectedProbes.scan();
            const family = query?.family || "all";
            const devices = (passive.devices || []).filter((device) => family === "all" || device.family === family);
            return { ...passive, devices };
        },
        resolveExecutable: (executable) => host._resolveOpenOcdPath(executable),
        coordinator: probeCoordinator,
        authorization: flashAuthorization,
        nativeFlash,
        cwd: () => host._commandContext().cwd,
        assertFlashAvailable: () => host._samplingConfiguration.assertAvailable("flash"),
        prepare: (options, settings) => host._probeConnectionService.prepare(options, settings),
        recordSuccess: (connection) => host._probeConnectionService.recordSuccess(connection),
        recordFlashed: (entry) => host._firmwareRecord.record(entry),
        forgetFirmware: () => host._firmwareRecord.forget(),
        isDebugActive: () => host._debugBridge.hasAnySession || !!host.debugLaunch.liveSession(),
        yieldRtt: (operation) => host._rtt?.yieldForRestart(operation),
        yieldOwnRtt: (operation) => host._rtt?.yieldOwnSession(operation),
        notifyRtt: () => host._rtt?.onSessionsChanged(),
        getBackendRouter: () => host._backendRouter
    });
    let bridgeRegistry = null;
    const storageDir = context.globalStorageUri?.fsPath;
    if (storageDir) {
        // One instance entry per window; startup also removes entries whose host process has exited.
        bridgeRegistry = new BridgeRegistry({
            storageDir,
            hostApp: vscode.env?.appName || "",
            extensionVersion: context.extension?.packageJSON?.version || ""
        });
        cleanupStaleEntries(storageDir).catch(() => {});
    }
    const agentService = new AgentService({
        Bridge: AgentBridge,
        isTrusted: () => vscode.workspace.isTrusted,
        workspaceProvider: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
        workspaceFoldersProvider: () => (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath),
        hasCubeMxProvider: () => Boolean(host._configurationStore?.snapshot?.()?.iocPath),
        registry: bridgeRegistry,
        onAudit: (entry) => host._auditAgentCall(entry),
        handlers: createAgentRoutes(host)
    });
    const mcpRegistration = new McpRegistration({
        vscode,
        context,
        t: (key, params) => host._t(key, params),
        isAvailable: () => host._mcpAvailable(),
        isEnabled: () => host._mcpAvailable() && host._agentAccessDecision().enabled,
        instanceId: () => host._agentService.instanceId(),
        onResolve: () => host._requestMcpBridge(),
        post: (message) => host._webviewView?.webview.postMessage(message)
    });
    const legacySkillsCleanup = new LegacySkillsCleanup({
        vscode,
        t: (key, params) => host._t(key, params),
        notices: () => host._notices
    });
    return { agentFlashService, bridgeRegistry, agentService, mcpRegistration, legacySkillsCleanup };
}

// The composition root: builds the services the MainViewProvider owns and connects their callbacks to it. host is the
// provider; callbacks read its members when they run, so a member replaced later (by a test) takes effect. vscode comes
// from the provider module, so a provider can be built with a fake VS Code API.
/**
 * @param {any} host
 * @param {any} context The extension context.
 * @param {{ vscode: any }} modules
 */
function createServices(host, context, { vscode }) {
    const agentPermissions = new AgentPermissions({
        storage: context.workspaceState,
        available: () => !!vscode.workspace.isTrusted && !!vscode.workspace.workspaceFolders?.length,
        channelEnabled: () => host._agentAccessDecision().enabled,
        enableChannel: () => host.setAgentAccess("enabled")
    });
    const { AgentAuthorizationPolicy } = require("./services/agentAuthorizationPolicy");
    const agentAuthorizationPolicy = new AgentAuthorizationPolicy({
        isTrusted: () => !!vscode.workspace.isTrusted && !!vscode.workspace.workspaceFolders?.length,
        isAgentEnabled: () => host._agentAccessDecision().enabled,
        isFullAccess: agentPermissions.isAllowed
    });
    const fullAccess = () => agentAuthorizationPolicy.isFullAccess();
    const probe = createProbeServices(host, context, vscode);
    const sampling = createSamplingServices(host, context, vscode);
    const { debugBridge } = sampling;
    const peripheralWriteAuthorization = new PeripheralWriteAuthorization({
        fullAccess,
        policy: agentAuthorizationPolicy
    });
    const flashAuthorization = new FlashAuthorization({
        storage: context.workspaceState,
        fullAccess,
        policy: agentAuthorizationPolicy
    });
    const peripheralAccessService = new PeripheralAccessService({
        debugBridge,
        samplingSession: () =>
            host._sampling.intent &&
            host._sampling.running &&
            !host._sampling.closing &&
            !host._sampling.exitUnconfirmed &&
            !host._sampling.session?.stopped
                ? host._sampling.session
                : null,
        configurationKey: () =>
            peripheralConfigurationKey(
                host._probeConnectionService.getConfig(),
                host._commandContext().cwd,
                host._probeConnectionService.getSuccessfulConnection(),
                host._backendRouter?.activeBackend?.()?.selectionFingerprint?.() ?? null,
                host._backendRegistry?.allSettingKeys?.() || null
            ),
        supportsRunning: () =>
            !!(
                host.debugLaunch.managedServer?.capabilities?.runtimeRead &&
                host.debugLaunch.managedServer?.capabilities?.peripherals !== false &&
                host.debugLaunch.managedSessionId === host._debugBridge.activeSession?.id
            ),
        supportsRunningWrite: () =>
            !!(
                host.debugLaunch.managedServer?.capabilities?.runtimeRead &&
                host.debugLaunch.managedServer?.capabilities?.peripherals !== false &&
                host.debugLaunch.managedServer?.capabilities?.write !== false &&
                host.debugLaunch.managedSessionId === host._debugBridge.activeSession?.id
            ),
        assertCurrent: (session, write) => {
            if (session === host._debugBridge) {
                if (write) host._writes.assertSessionCurrent(session);
                return;
            }
            if (host._backendRouter?.assertSessionCurrent) {
                host._backendRouter.assertSessionCurrent(session, {
                    probeConnectionService: host._probeConnectionService,
                    purpose: write ? "write" : "read"
                });
            } else {
                host._probeConnectionService.assertCurrent(session);
            }
            if (write) {
                assertWriteIdentity(session.options);
                const backendId =
                    session?.options?.backendId ||
                    session?.backendId ||
                    session?.options?.samplingBackend ||
                    session?.options?.backend;
                const registeredBackend = backendId ? host._backendRouter?.getBackend?.(backendId) : null;
                if (
                    registeredBackend &&
                    !session?.options?.settingsIdentity &&
                    registeredBackend.facets?.sampling?.requiresActiveSessionForWrite !== true
                ) {
                    host._writes.sessionConnection(session);
                }
            }
        },
        connectionIdentity: (session) => ({
            workspace: host._commandContext().cwd,
            ...host._writes.sessionConnection(session),
            targetIdentity: observedTargetIdentity(
                (session === host._debugBridge ? host.debugLaunch.managedServer : session)?.options?.targetCheck
                    ?.checkId
            )
        }),
        quiescePaused: async () => {
            if (host.debugLaunch.managedServer && !(await host.debugLaunch.managedServer.waitForIdle(2000)))
                throw Object.assign(new Error("Target access is still in progress"), {
                    code: "DEBUG_CONTROL_BUSY"
                });
        },
        withProbe: (handler) =>
            host._agentOps.withProbe(handler, {
                allowPausedDebugRead: true,
                peripheralAccess: true
            })
    });
    const svdPeripheralService = new SvdPeripheralService({
        accessProvider: peripheralAccessService,
        workerPath: path.join(__dirname, "svdWorker.js"),
        loadBoundSvd: () => host._svdManager.peekBound(host._commandContext().folder),
        debugBridge,
        authorization: peripheralWriteAuthorization
    });
    const firmwareRecord = new FirmwareRecord(context.workspaceState);
    const nativeFlash = new NativeFlashService({
        prepareConnection: (cwd) => host._nativeSamplingService.prepareStandalone(cwd, true),
        getConfig: () => host._configurationStore.snapshot(),
        forgetFirmware: () => firmwareRecord.forget()
    });
    const writeAuthorization = new WriteAuthorization(context.workspaceState, {
        fullAccess,
        policy: agentAuthorizationPolicy
    });
    const rttInputAuthorization = new RttInputAuthorization(context.workspaceState, {
        fullAccess,
        policy: agentAuthorizationPolicy
    });
    const backendRegistry = createDefaultBackendRegistry(host, { vscode });
    const backendRouter = new BackendRouter({
        registry: backendRegistry,
        getConfig: () => frontendConfiguration(vscode),
        workspaceState: context.workspaceState,
        isBusy: () => !!(probe.probeCoordinator.anyActive() || debugBridge.hasAnySession),
        getActiveOperations: () => activeOperationNames(host, probe.probeCoordinator, debugBridge),
        onGenerationChanged: () => {
            probe.probeCoordinator.releaseIdle();
            writeAuthorization.confirmations.clear();
            peripheralWriteAuthorization.confirmations.clear();
            rttInputAuthorization.confirmations.clear();
            flashAuthorization.confirmations.clear();
            host._deploymentController?.onBackendChanged();
            host._notices?.clear("config", "mcu-vscode.autoDetect");
        },
        t: (key, params) => host._t(key, params)
    });
    return {
        ...probe,
        ...sampling,
        extensionUpdates: new ExtensionUpdates({ vscode, context, notices: () => host._notices }),
        samplingConfiguration: new SamplingConfiguration({ host, vscode }),
        nativeSamplingService: new NativeSamplingService({
            extensionPath: context.extensionPath,
            snapshot: () => host._configurationStore.snapshot(),
            selection: () => host._probeConnectionService.getSuccessfulConnection(),
            inventory: () => host._connectedProbes.scan(),
            getBackendGeneration: () => host._samplingConfiguration.currentGeneration()
        }),
        ...createWorkspaceServices(host, context, vscode, fullAccess, agentAuthorizationPolicy),
        ...createAgentServices(host, context, vscode, {
            probeCoordinator: probe.probeCoordinator,
            flashAuthorization,
            nativeFlash
        }),
        backendRegistry,
        backendRouter,
        runtimeSampleHold: new RuntimeSampleHold(),
        samplingCoordinator: new SamplingCoordinator(),
        rtosViewService: new RtosViewService(debugBridge, {
            isBackendUnsupported: () =>
                host._samplingConfiguration?.status().capabilities?.rtos?.state === "unsupported"
        }),
        agentPermissions,
        agentAuthorizationPolicy,
        writeAuthorization,
        rttInputAuthorization,
        peripheralWriteAuthorization,
        flashAuthorization,
        firmwareRecord,
        flashService: new FlashService(openocdRunner, nativeFlash),
        deploymentController: new DeploymentController(host, { vscode }),
        faultService: new FaultService(faultInfo, elfSymbols),
        peripheralAccessService,
        svdPeripheralService,
        peripheralViewService: new PeripheralViewService({ peripherals: svdPeripheralService, debugBridge }),
        debugControlService: new DebugControlService({
            vscode,
            debugBridge,
            workspaceProvider: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
            startDebug: (startOptions) => host.debugLaunch.start(undefined, undefined, false, startOptions),
            firmwareConsistency: async () => {
                const elfPath = host._context.workspaceState.get(CACHE_KEYS.elfPath);
                if (!elfPath) return {};
                try {
                    return host._writes.firmwareConsistency({
                        elf: await inspectElf(validation.cleanWindowsPath(elfPath))
                    });
                } catch {
                    return {};
                }
            },
            waitForRelease: (session) => host.debugLaunch.sessionReleased(session)
        }),
        sidebarDataBreakpoints: new SidebarDataBreakpoints({ host, bridge: debugBridge, vscode })
    };
}

module.exports = { createServices, createRttController, createRttTerminals };
