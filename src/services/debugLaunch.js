"use strict";
const { frontendConfiguration } = require("./frontendSettings");
const {
    isSupportedDebugSession,
    normalizeDebugServerOptions,
    resolveRtos,
    startupTrace,
    validateDebugConfiguration
} = require("./debugConfiguration");
const { SharedDebugGroup } = require("./sharedDebugGroup");
const { resolvePrettyPrinting, configuredPrettyPrintingMode } = require("./prettyPrinting");
const { normalizeDebugImages } = require("./debugImages");
const { createDefaultBackendRouter } = require("../backends");
const { sessionPolicyFor } = require("./samplingSessionLauncher");

function serverPolicyFor(server) {
    return sessionPolicyFor(server);
}

function shouldRecordServerSuccess(server) {
    if (!server) return false;
    const policy = serverPolicyFor(server);
    return (
        policy.recordConnectionSuccess === true &&
        server.capabilities?.recordConnectionSuccess !== false &&
        server.options?.recordConnectionSuccess !== false
    );
}
const path = require("path");
const { assertWriteIdentity } = require("../hardware/probeConnection");
const { requiresFlashBounds } = require("../hardware/openocdFlash");
const { isTcpBackend } = require("../hardware/probeSpeedPolicy");
const { serializeError, toUiError } = require("./errorEnvelope");
const { COMMAND_FAILURE_TITLES } = require("./noticeService");
const { debugReadPlanKey } = require("./liveWatchService");
const { addPeripheralViewerSvd } = require("./peripheralViewerIntegration");
const crypto = require("crypto");
const { DebugLifecycle, DEBUG_STARTUP_TIMEOUT_MS, debugStartupTimeoutMs } = require("./debugLifecycle");
const { GdbWarmup } = require("./gdbWarmup");
const { cleanWindowsPath } = require("../validation");
const { CACHE_KEYS } = require("../cacheKeys");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { runDownload } = require("./flashCommand");
const { deploymentError } = require("../deployment/schema");

/** @returns {Promise<Record<string, any> | null>} */
async function applyDeploymentDebugStrategy(deploymentDebug, configuration, host, vscode, resource) {
    /** @type {Record<string, any>} */
    const effectiveConfig = configuration ? { ...configuration } : {};
    if (!deploymentDebug) return effectiveConfig;
    if (deploymentDebug.strategy === "deployThenReset") {
        const deployed = await runDownload(host, vscode, resource);
        if (!deployed) return null;
        effectiveConfig.loadFiles = [];
        effectiveConfig.entryBreakpointType = effectiveConfig.entryBreakpointType || "hardware";
    } else if (deploymentDebug.strategy === "ramDirectLoad") {
        effectiveConfig.postDownloadReset = false;
        effectiveConfig.entryBreakpointType = effectiveConfig.entryBreakpointType || "hardware";
        effectiveConfig.__emberprobeRamImage = deploymentDebug.ramImage;
        const vec = `0x${deploymentDebug.ramImage.address.toString(16)}`;
        const ramInit = [
            `set *(uint32_t*)0xE000ED08 = ${vec}`,
            `set $sp = *(uint32_t*)(${vec})`,
            `set $pc = *(uint32_t*)(${vec} + 4)`
        ];
        effectiveConfig.postLaunchCommands = [...ramInit, ...(effectiveConfig.postLaunchCommands || [])];
    } else if (deploymentDebug.strategy === "noDownload") {
        effectiveConfig.loadFiles = [];
        effectiveConfig.entryBreakpointType = effectiveConfig.entryBreakpointType || "hardware";
    }
    return effectiveConfig;
}

// Debug sessions on the managed probe: the debug and attach commands, the managed OpenOCD debug server, shared debug
// groups, the startup watchdog and its failure cleanup, external GDB attach, the VS Code debug session and adapter
// events, and sampling restored afterwards. host is the MainViewProvider.
class DebugLaunch {
    /**
     * @param {any} host
     * @param {{ vscode: any, ensureDebugTools: Function, findWarmupDebugTools: Function, openocdScripts: any,
     *     OpenOcdDebugController: any, allocateDebugPorts: Function, NativeDebugSession?: any }} modules Taken from the provider module, so
     *     tests can replace them through loadProvider.
     * @param {Pick<typeof SYSTEM_CLOCK, "schedule" | "cancel">} clock
     */
    constructor(host, { vscode, ...modules }, clock = SYSTEM_CLOCK) {
        this.host = host;
        this._vscode = vscode;
        this._modules = modules;
        this.lifecycle = new DebugLifecycle();
        this.gdbWarmup = new GdbWarmup();
        this.clock = clock;
        this.managedServer = null;
        this.managedGroup = null;
        this.managedToken = "";
        this.managedSessionId = "";
        this.runtimeResumeTimer = null;
        this.commandPending = false;
        this.gdbWarmupTimer = null;
        this.terminatedSessionIds = new Set();
        this.sessionReleases = new Map();
        this._fallbackRouter = null;
    }
    _router() {
        return (
            this.host._backendRouter ||
            (this._fallbackRouter ??= createDefaultBackendRouter(this.host, {
                vscode: this._vscode,
                OpenOcdDebugController: this._modules.OpenOcdDebugController,
                allocateDebugPorts: this._modules.allocateDebugPorts
            }))
        );
    }
    _externalBackend(config = null) {
        const router = this._router();
        return (
            (config ? router.findExternalBackendForConfiguration?.(config) : null) ||
            router.resolveExternalBackend?.() ||
            null
        );
    }
    _externalService(config = null) {
        return this._externalBackend(config)?.facets?.debug?.service?.() || this.host._externalDebug || null;
    }
    _isExternalSession(session) {
        if (!session) return false;
        const router = this._router();
        return Boolean(router.findExternalBackendForSession?.(session) || this._externalService()?.matches?.(session));
    }
    get starting() {
        return this.host._probeCoordinator?.isActive("debugStart") ?? false;
    }
    // Start debugging. startOptions.attach keeps a managed OpenOCD but sends an attach request that only halts,
    // without reset or download, to preserve the current state.
    adapterDescriptor(session, executable) {
        const router = this._router();
        const externalBackend = router.findExternalBackendForSession?.(session);
        const backend =
            externalBackend ||
            (session.configuration.__emberprobeBackendId
                ? router.getBackend?.(session.configuration.__emberprobeBackendId)
                : null) ||
            router.activeBackend();
        const mode = externalBackend ? "external" : session.configuration.__emberprobeBackendId || backend.id;
        const caps = session.configuration.__emberprobeCapabilities || backend?.facets?.debug?.capabilities || {};
        const args = [...(executable.args || []), "--emberprobe-mode=" + mode];
        if (caps.dataBreakpoints === false) args.push("--emberprobe-no-data-breakpoints");
        if (caps.rtos === false) args.push("--emberprobe-no-rtos");
        if (caps.supportsRestart === false || externalBackend) args.push("--emberprobe-no-restart");
        return new this._vscode.DebugAdapterExecutable(executable.command, args, executable.options);
    }

    _assertStartNotBusy(interactive, warn) {
        if (this.host._agentOps.readRunning) {
            if (!interactive)
                throw Object.assign(new Error("The debug probe is busy with agentRead"), {
                    code: "PROBE_BUSY",
                    activeOperation: "agentRead",
                    details: { activeOperation: "agentRead", requestedOperation: "debugStart" }
                });
            return warn("msg.agentReadBusy");
        }
        if (this.commandPending || this.starting) {
            if (!interactive)
                throw Object.assign(new Error("A debug session is already starting"), {
                    code: "PROBE_BUSY",
                    activeOperation: "debugStart",
                    details: { activeOperation: "debugStart", requestedOperation: "debugStart" }
                });
            return warn("msg.debugBusy");
        }
        // Agent attachment can halt the target. Only the IDE can hand off an active Live Watch.
        const coordinator = this.host._probeCoordinator;
        if (!interactive && coordinator?.anyActive(["liveWatch", "liveStart"]))
            coordinator.assertAvailable("debugStart");
        return true;
    }

    async start(resource, configuration, interactive = true, startOptions) {
        let probePrepared = false;
        let startAccepted = false;
        let ownsPending = false;
        const request = configuration?.request || (startOptions?.attach ? "attach" : "launch");
        const feature = request === "attach" ? "attachDebug" : "debug";
        const explicitRouter = this.host._backendRouter;
        const router = this._router();
        const cmd = request === "attach" ? "mcu-vscode.attachDebug" : "mcu-vscode.debug";
        const warn = (key) => {
            this.host._notices.notify("flash", cmd, { level: "warning", key });
            return false;
        };
        try {
            if (router.findExternalBackendForConfiguration?.(configuration))
                throw new Error("Use an explicit F5 external attach configuration");
            this._externalService()?.assertPhysicalAvailable();
            const operation = router.requireOperation(feature);
            if (!this._assertStartNotBusy(interactive, warn)) return false;
            this.commandPending = true;
            this.host._postProbeOperationStatus();
            ownsPending = true;
            this._startupCmd = cmd;
            this.startupErrorReported = false;
            this.startupFailureCleanedUp = false;
            const startup = configuration?.performanceTrace ? startupTrace() : null;
            const serverOptions = normalizeDebugServerOptions(configuration || {}, false, router);
            operation.facet?.validateConfig?.(configuration || {}, serverOptions, undefined, request);
            const backend = this.host._samplingConfiguration;
            const debugFacet = operation.facet;
            const usesOpenOcd = debugFacet.usesOpenOcd !== false;
            const backendGeneration = backend?.currentGeneration?.();
            const assertBackend = () => {
                router.assertOperationCurrent(operation, feature);
                if (!explicitRouter && backendGeneration !== undefined)
                    backend.assertGeneration(backendGeneration, "debug");
            };
            if (!explicitRouter) backend?.assertAvailable?.("debug");
            const { folder: workspaceFolder } = this.host._commandContext(resource);
            let deploymentDebug = null;
            if (
                workspaceFolder &&
                request === "launch" &&
                configuration?.loadFiles === undefined &&
                this.host._deploymentController
            ) {
                deploymentDebug = await this.host._deploymentController.resolveDebugLaunch(
                    configuration,
                    workspaceFolder
                );
            }
            if (
                deploymentDebug?.strategy === "ramDirectLoad" &&
                (!usesOpenOcd ||
                    (configuration?.executable &&
                        path.resolve(configuration.cwd || workspaceFolder.uri.fsPath, configuration.executable) !==
                            deploymentDebug.symbolsElf))
            ) {
                throw deploymentError("deployment.ramImage");
            }
            let elfPath =
                configuration?.executable ||
                deploymentDebug?.symbolsElf ||
                this.host._context.workspaceState.get(CACHE_KEYS.elfPath);
            if (deploymentDebug && !elfPath) throw deploymentError("deployment.debugNeedsSymbols");
            const debuggerCfg =
                typeof debugFacet.resolveProbeConfig === "function"
                    ? await debugFacet.resolveProbeConfig({ configuration, serverOptions })
                    : this.host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                      (usesOpenOcd && (await this.host._probeConnectionService.resolveProbe()));
            const mcuCore = this.host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            if (!elfPath || (usesOpenOcd && (!debuggerCfg || !mcuCore))) return warn("msg.configIncomplete");
            // Parsed before taking the probe lease, so an invalid value fails without any startup cleanup. Parsed
            // once, because the OpenOCD arguments and the adapter launch config must see the same value.
            const rtos = resolveRtos(configuration, frontendConfiguration(this._vscode).get("rtos", ""));
            elfPath = cleanWindowsPath(elfPath);
            if (!workspaceFolder) return warn("msg.openWorkspaceForDebug");
            const effectiveConfig = await applyDeploymentDebugStrategy(
                deploymentDebug,
                configuration,
                this.host,
                this._vscode,
                resource
            );
            if (!effectiveConfig) return null;
            delete effectiveConfig.__emberprobeRuntimeCheck;
            const check = await this.host._deploymentController?.runtimeCheck?.(
                workspaceFolder,
                deploymentDebug,
                request
            );
            if (check) effectiveConfig.__emberprobeRuntimeCheck = check;
            let cortexTools = await this._modules.ensureDebugTools(
                this._vscode,
                workspaceFolder,
                this.host._context.workspaceState,
                (key) => this.host._t(key),
                undefined,
                effectiveConfig
            );
            // The user dismissed the toolchain prompt: a cancellation, not a failure.
            if (!cortexTools) return null;
            startup?.phase("tools");
            // Finish a cold start before holding the probe. Background preparation normally already
            // completed; overlap any remainder with OpenOCD/SVD resolution, never a second cold GDB.
            const warming = this.gdbWarmup?.warm(cortexTools.gdbPath);
            const ownDebug = frontendConfiguration(this._vscode, workspaceFolder.uri);
            const images = normalizeDebugImages(effectiveConfig, effectiveConfig.cwd || workspaceFolder.uri.fsPath);
            debugFacet.validateImages?.(images, serverOptions, rtos, request);
            const pretty = resolvePrettyPrinting(
                effectiveConfig,
                {
                    prettyPrintingMode: configuredPrettyPrintingMode(ownDebug),
                    prettyPrinterFiles: ownDebug.get("prettyPrinterFiles", [])
                },
                effectiveConfig.cwd || workspaceFolder.uri.fsPath
            );
            // Use the same OpenOCD path as programming, so debugging works when OpenOCD is not on PATH
            const configuredOpenOcdPath =
                serverOptions.serverpath || frontendConfiguration(this._vscode).get("openocdPath", "openocd");
            const [resolvedSvdPath, openocdPath] = await Promise.all([
                effectiveConfig.svdFile ||
                    effectiveConfig.svdPath ||
                    this.host._svdManager.pathForDebug(workspaceFolder),
                usesOpenOcd ? this.host._resolveOpenOcdPath(configuredOpenOcdPath) : null
            ]);
            if (usesOpenOcd && !openocdPath) return false;
            startup?.phase("openocd");
            await warming;
            startup?.phase("warmup");
            if (this.host._shutdownPromise || this._vscode.workspace.isTrusted === false) return false;
            assertBackend();
            const svdPath = cleanWindowsPath(resolvedSvdPath);
            if (usesOpenOcd) {
                if (typeof debugFacet.resolveLaunch === "function") {
                    debugFacet.resolveLaunch(
                        openocdPath,
                        debuggerCfg,
                        mcuCore,
                        undefined,
                        this._modules.openocdScripts
                    );
                } else {
                    this._modules.openocdScripts.resolveOpenOcdLaunch(openocdPath, debuggerCfg, mcuCore);
                }
            }
            if (serverOptions.serverGroup) {
                router.assertAvailable("multicoreDebug");
                const grouped = await this.prepareGroupedConfiguration({
                    folder: workspaceFolder,
                    executable: openocdPath,
                    probe: debuggerCfg,
                    target: mcuCore,
                    cfg: frontendConfiguration(this._vscode),
                    interactive,
                    rtos,
                    operation,
                    serverOptions,
                    assertBackend,
                    debugConfig: {
                        ...effectiveConfig,
                        ...serverOptions,
                        request,
                        ...cortexTools,
                        ...pretty,
                        ...images,
                        type: "emberprobe",
                        executable: elfPath,
                        cwd: effectiveConfig.cwd || workspaceFolder.uri.fsPath,
                        runToEntryPoint: effectiveConfig.runToEntryPoint ?? "main",
                        ...(svdPath ? { svdFile: cleanWindowsPath(effectiveConfig.svdFile) || svdPath } : {}),
                        rtos
                    }
                });
                startAccepted = true;
                return addPeripheralViewerSvd(grouped, cleanWindowsPath(grouped.svdPath) || svdPath);
            }
            await this.prepareProbe(workspaceFolder, interactive);
            startup?.phase("prepare");
            probePrepared = true;
            assertBackend();
            this.startLease = this.host._probeCoordinator.acquire("debugStart");
            if (this.host._probeCoordinator.idleClosing) await this.host._probeCoordinator.waitForIdleRelease();
            const cwd = effectiveConfig.cwd || workspaceFolder.uri.fsPath;
            const managed =
                typeof debugFacet.startManagedDebug === "function"
                    ? await debugFacet.startManagedDebug({
                          cwd,
                          executable: elfPath,
                          request,
                          loadFiles: images.loadFiles,
                          rtos,
                          serverOptions,
                          interactive,
                          phase: startup?.phase,
                          operation,
                          debugLaunch: this
                      })
                    : usesOpenOcd
                      ? await this.startManagedServer(
                            openocdPath,
                            debuggerCfg,
                            mcuCore,
                            frontendConfiguration(this._vscode),
                            interactive,
                            rtos,
                            { ...serverOptions, request },
                            startup?.phase,
                            operation
                        )
                      : await this.startCustomServer(
                            {
                                cwd,
                                executable: elfPath,
                                request,
                                loadFiles: images.loadFiles,
                                rtos,
                                serverOptions,
                                interactive
                            },
                            startup?.phase,
                            operation
                        );
            assertBackend();
            this.serverLease = this.startLease.transition("debugServer");
            this.managedToken = crypto.randomUUID();
            const debugConfig = addPeripheralViewerSvd(
                {
                    ...effectiveConfig,
                    ...serverOptions,
                    type: "emberprobe",
                    name: effectiveConfig.name || this.host._t("msg.debugConfigName"),
                    request,
                    cwd,
                    executable: elfPath,
                    gdbTarget: managed.gdbTarget,
                    __emberprobeBackendId: operation.backend.id,
                    runToEntryPoint: effectiveConfig.runToEntryPoint ?? "main",
                    __emberprobeManagedToken: this.managedToken
                },
                cleanWindowsPath(effectiveConfig.svdPath) || svdPath
            );
            if (svdPath) debugConfig.svdFile = cleanWindowsPath(effectiveConfig.svdFile) || svdPath;
            // The adapter uses this.host to decide whether it runs RTOS-aware; an explicit empty value must override an
            // old value in launch.json.
            if (rtos) debugConfig.rtos = rtos;
            else delete debugConfig.rtos;
            Object.assign(debugConfig, cortexTools);
            Object.assign(debugConfig, pretty);
            Object.assign(debugConfig, images);
            // Debug downloads use the sidebar's programming clock (see docs/design/flash-and-debug.md).
            debugFacet.decorateLaunchConfig?.(debugConfig, this.managedServer?.options, mcuCore, managed);
            if (startup)
                debugConfig.__emberprobeStartupTrace = startup.finish(this.gdbWarmup?.snapshot?.(cortexTools.gdbPath));
            const startupGate = this.armStartupWatchdog(debugConfig);
            if (configuration) {
                startAccepted = true;
                return debugConfig;
            }
            const startRequest = Promise.resolve(
                this._vscode.debug.startDebugging(workspaceFolder, debugConfig, { suppressDebugView: true })
            ).then(
                (started) => ({ kind: "result", started }),
                (error) => ({ kind: "error", error })
            );
            const outcome = await Promise.race([startRequest, startupGate]);
            if (outcome.kind === "error") throw outcome.error;
            if (outcome.kind === "timeout" || outcome.kind === "terminated" || outcome.kind === "failed") {
                await this.handleStartupFailure(this.lifecycle.session, this.host._t("msg.debugStartFailed"));
                return false;
            }
            const started = outcome.kind === "ready" ? true : outcome.started;
            startAccepted = started === true;
            if (!started) {
                await this.handleStartupFailure(this.lifecycle.session, this.host._t("msg.debugStartFailed"));
                return false;
            }
            // VS Code may accept the request before GDB has attached. Keep the sidebar pending
            // until both initialized and launch have arrived, terminates, or the bounded watchdog fires.
            if (outcome.kind === "result") {
                const initialized = await startupGate;
                if (initialized.kind !== "ready") {
                    await this.handleStartupFailure(this.lifecycle.session, this.host._t("msg.debugStartFailed"));
                    return false;
                }
            }
            return true;
        } catch (err) {
            this.clearStartupWatchdog();
            console.error("Debug start failed:", err.stack || err.message);
            this.host._notices.notify("flash", cmd, {
                level: "error",
                titleKey: COMMAND_FAILURE_TITLES[cmd],
                error: err
            });
            if (probePrepared) {
                await this.stopManagedServer();
                await this.restoreSampling();
            }
            throw err; // Reported above; callers outside the sidebar still see the failure.
        } finally {
            if (ownsPending) {
                if (this.starting && !this.managedServer) this.startLease?.release();
                if (!startAccepted) this.clearStartupWatchdog();
                this.commandPending = false;
                this.host._postProbeOperationStatus();
            }
        }
    }
    async startNativeServer({ cwd, executable, request, loadFiles }, phase = undefined, operation = undefined) {
        const feature = request === "attach" ? "attachDebug" : "debug";
        const resolved = operation || this._router().requireOperation(feature);
        if (typeof resolved.facet?.startManagedDebug !== "function") {
            throw Object.assign(new Error(`Backend ${resolved.backend.id} does not support native managed debug`), {
                code: "BACKEND_UNSUPPORTED"
            });
        }
        return resolved.facet.startManagedDebug({
            cwd,
            executable,
            request,
            loadFiles,
            phase,
            operation: resolved,
            debugLaunch: this
        });
    }
    async startCustomServer(
        { cwd, executable, request, loadFiles, rtos = "", serverOptions = {}, interactive = true },
        phase = undefined,
        operation = undefined
    ) {
        const feature = request === "attach" ? "attachDebug" : "debug";
        const router = this._router();
        const resolved = operation || router.requireOperation(feature);
        router.assertOperationCurrent(resolved, feature);
        const debugFacet = resolved.facet;
        const connection =
            typeof debugFacet.prepareConnection === "function"
                ? await debugFacet.prepareConnection({
                      cwd,
                      executable,
                      request,
                      loadFiles,
                      rtos,
                      interactive,
                      serverOptions
                  })
                : {};
        phase?.("preflight");
        if (request !== "attach" && connection?.selectionIdentity) assertWriteIdentity(connection);
        router.assertOperationCurrent(resolved, feature);
        const options = {
            ...serverOptions,
            ...connection,
            backendId: resolved.backend.id,
            cwd,
            executable,
            request,
            rtos,
            mode: "debug",
            intervalMs: this.host._sampling?.intervalMs
        };
        let server = null;
        const handlers = {
            onConnectionConfirmed: () => {
                if (this.managedServer === server && shouldRecordServerSuccess(server))
                    void this.host._probeConnectionService?.recordSuccess?.(server.options);
            },
            onSample: (samples, t, consumers) => this.host._sampling?.handleRawSamples?.(samples, t, consumers),
            onSampleFrames: (frames, consumers) => this.host._sampling?.handleRawSampleFrames?.(frames, consumers),
            onSampleGap: (gap) => {
                if (this.managedServer === server) this.host._sampling?.handleSampleGap?.(gap);
            },
            onError: (message) => this.host._postLive?.({ type: "liveError", ...toUiError(message) }),
            onDegraded: (error) => this.reportRuntimeDegraded(server, error),
            onDisconnect: (error) => {
                if (this.managedServer !== server || server.state === "stopping") return;
                if (this.lifecycle.pending) this.reportStartupFailure(error);
                const session = this.lifecycle.session || this.liveSession();
                if (session && this.matchesManagedSession(session))
                    void Promise.resolve(this._vscode.debug?.stopDebugging?.(session)).catch(console.error);
            }
        };
        server = debugFacet.createServer(options, handlers, this._modules);
        this.managedServer = server;
        try {
            const info = await server.start();
            this.host._rtt?.onSessionsChanged();
            phase?.("server");
            return info;
        } catch (error) {
            const closed = await server.stop?.().catch(() => false);
            if (closed !== false && this.managedServer === server) this.managedServer = null;
            throw error;
        }
    }
    async startManagedServer(
        executable,
        probe,
        target,
        cfg,
        interactive = true,
        rtos = "",
        serverOptions = {},
        phase = undefined,
        operation = undefined
    ) {
        const feature = serverOptions.request === "attach" ? "attachDebug" : "debug";
        const router = this._router();
        const debugResolved = operation || router.requireOperation(feature);
        if (operation) router.assertOperationCurrent(operation, feature);
        const selection = normalizeDebugServerOptions(serverOptions);
        const debugFacet = debugResolved.facet;
        const connection =
            typeof debugFacet.prepareConnection === "function"
                ? await debugFacet.prepareConnection({
                      executable,
                      probe,
                      target,
                      interactive,
                      request: serverOptions.request
                  })
                : await this.host._probeConnectionService.prepare({ executable, probe, target }, interactive);
        phase?.("preflight");
        // Launch downloads firmware through GDB; attach can still inspect an unverified USB attachment.
        if (serverOptions.request !== "attach") assertWriteIdentity(connection);
        let lastError = null;
        const inspect = typeof cfg.inspect === "function" ? cfg.inspect("tclPort") : null;
        const fixedTcl = !!(inspect && (inspect.workspaceValue !== undefined || inspect.globalValue !== undefined));
        const backendId = debugResolved.backend.id;
        for (let attempt = 0; attempt < (fixedTcl ? 1 : 3); attempt++) {
            const fixedPort = fixedTcl ? await this.host._resolveTclPort(cfg) : null;
            const coreCount = selection.numberOfProcessors || 1;
            const allocated =
                typeof debugFacet.allocatePorts === "function"
                    ? await debugFacet.allocatePorts(
                          coreCount + (fixedTcl ? 0 : 1),
                          fixedTcl ? [fixedPort] : [],
                          this._modules.allocateDebugPorts
                      )
                    : await this._modules.allocateDebugPorts(
                          coreCount + (fixedTcl ? 0 : 1),
                          fixedTcl ? [fixedPort] : []
                      );
            const tclPort = fixedTcl ? fixedPort : allocated.shift();
            const gdbPort = allocated[selection.targetProcessor || 0];
            const serverOptionsPayload = {
                ...selection,
                backendId,
                executable,
                isolated: true,
                probe,
                transport: cfg.get("transport", "auto"),
                rtos,
                target,
                ...connection,
                port: tclPort,
                gdbPort,
                ...(selection.numberOfProcessors ? { gdbPorts: allocated } : {}),
                mode: "debug",
                intervalMs: this.host._sampling.intervalMs
            };
            const serverHandlers = {
                onConnectionConfirmed: () => {
                    if (this.managedServer === server && shouldRecordServerSuccess(server))
                        void this.host._probeConnectionService.recordSuccess(server.options);
                },
                onSample: (samples, t, consumers) => this.host._sampling.handleRawSamples(samples, t, consumers),
                onSampleFrames: (frames, consumers) => this.host._sampling.handleRawSampleFrames(frames, consumers),
                onSampleGap: (gap) => {
                    if (this.managedServer === server) this.host._sampling.handleSampleGap(gap);
                },
                onStatus: (status) => {
                    if (this.managedServer !== server) return;
                    if (status?.key === "live.debugRuntimeSampling") {
                        // Recovery notifications can arrive after GDB paused or sampling was disabled.
                        this.host._postConsumerStatuses(this.host._sampling.status());
                    } else if (status?.key === "live.debugTclDegraded") {
                        this.host._postConsumerStatuses({
                            mode: "debug-running-degraded",
                            key: status.key,
                            source: server.options?.backendId || backendId,
                            canRead: false,
                            canWrite: false,
                            snapshotReady: false,
                            intentEnabled: this.host._sampling.intent,
                            running: this.host._sampling.intent
                        });
                    }
                },
                onError: (message) =>
                    this.host._postLive({
                        type: "liveError",
                        ...toUiError(message)
                    }),
                onDegraded: (error) => this.reportRuntimeDegraded(server, error),
                onDisconnect: (error) => {
                    if (this.managedGroup && this.managedServer === server)
                        void this.handleSharedServerExit(error).catch((failure) =>
                            this.host._postLive({ type: "liveError", ...toUiError(failure) })
                        );
                    if (this.lifecycle.pending) this.reportStartupFailure(error);
                    this.host._postConsumerStatuses(
                        {
                            mode: "debug-server-exited",
                            key: error?.i18nKey || "live.serviceExited",
                            params: error?.i18nParams,
                            source: "none",
                            canRead: false,
                            canWrite: false,
                            snapshotReady: false,
                            message: error?.message,
                            diagnostic: serializeError(error)
                        },
                        true
                    );
                }
            };
            router.assertOperationCurrent(debugResolved, feature);
            const server = debugFacet.createServer(serverOptionsPayload, serverHandlers, {
                OpenOcdDebugController: this._modules.OpenOcdDebugController
            });
            this.managedServer = server;
            try {
                const info = await server.start();
                phase?.("server");
                return info;
            } catch (error) {
                lastError = error;
                const closed = await server.stop().catch(() => false);
                if (closed !== false && this.managedServer === server) this.managedServer = null;
                const portInUse =
                    ["TCL_PORT_IN_USE", "GDB_PORT_IN_USE", "OPENOCD_PORT_IN_USE"].includes(error?.code) ||
                    /address already in use|couldn't bind|bind failed|port\s+\d+\s+in use/i.test(error.message || "");
                if (closed === false || fixedTcl || !portInUse) break;
            }
        }
        throw lastError || new Error("Unable to start managed OpenOCD");
    }
    async stopManagedServer() {
        if (this.runtimeResumeTimer) clearTimeout(this.runtimeResumeTimer);
        this.runtimeResumeTimer = null;
        const server = this.managedServer;
        const lease = this.serverLease || this.startLease;
        const group = this.managedGroup;
        if (group) {
            await group.stop();
            this.managedGroup = null;
        }
        let cleanupError;
        if (server && !group) {
            server.setSamplingEnabled?.(false);
            // Keep the process and lease reachable if exit cannot be confirmed.
            try {
                const closed = await server.stop?.();
                if (closed === false) {
                    throw Object.assign(new Error("Managed debug server exit could not be confirmed"), {
                        code: "PROBE_EXIT_UNCONFIRMED"
                    });
                }
            } catch (error) {
                if (error.code !== "PROBE_RS_TARGET_CLEANUP_FAILED" || !error.details?.helperExited) throw error;
                cleanupError = error;
            }
        }
        if (this.managedServer === server) {
            this.managedServer = null;
            this.serverLease = null;
            this.managedToken = "";
            this.managedSessionId = "";
            this.host._sampling.resetRuntimeNotices();
        }
        if (!group) lease?.release();
        this.host._rtt?.onSessionsChanged();
        if (cleanupError)
            this.host._notices.notify("flash", "mcu-vscode.debug", { level: "error", error: cleanupError });
    }
    armStartupWatchdog(config = undefined) {
        return this.lifecycle.arm(debugStartupTimeoutMs(config), () => this.recoverStartupTimeout());
    }
    matchesManagedSession(session) {
        if (this._externalService()?.matches(session)) return true;
        if (this.managedGroup) return !!this.managedGroup.match(session);
        return !!(
            session &&
            this.managedToken &&
            session.configuration?.__emberprobeManagedToken === this.managedToken
        );
    }
    async prepareGroupedConfiguration({
        folder,
        executable,
        probe,
        target,
        cfg,
        interactive,
        rtos,
        operation = undefined,
        serverOptions,
        assertBackend = () => {},
        debugConfig
    }) {
        const workspace = folder.uri.toString();
        let group = this.managedGroup;
        const created = !group;
        if (!group) {
            await this.prepareProbe(folder, interactive);
            try {
                assertBackend();
                this.startLease = this.host._probeCoordinator.acquire("debugStart");
                const connection = await this.startManagedServer(
                    executable,
                    probe,
                    target,
                    cfg,
                    interactive,
                    rtos,
                    { ...serverOptions, request: debugConfig.request || "launch" },
                    undefined,
                    operation
                );
                assertBackend();
                this.serverLease = this.startLease.transition("debugServer");
                group = new SharedDebugGroup({
                    id: serverOptions.serverGroup,
                    workspace,
                    controller: this.managedServer,
                    lease: this.serverLease,
                    connection,
                    onFailure: (token, message) =>
                        this.failGroupedCore(token, message).catch((error) =>
                            this.host._postLive({
                                type: "liveError",
                                ...toUiError(error)
                            })
                        )
                });
                this.managedGroup = group;
            } catch (error) {
                await this.stopManagedServer();
                await this.restoreSampling();
                throw error;
            }
        }
        try {
            if (debugConfig.request !== "attach") assertWriteIdentity(group.controller.options);
            const router = this._router();
            if (typeof router?.assertSessionCurrent === "function") {
                router.assertSessionCurrent(group.controller, {
                    probeConnectionService: this.host._probeConnectionService,
                    purpose: "debug"
                });
            } else {
                this.host._probeConnectionService.assertCurrent(group.controller);
            }
            const tcp = debugConfig.request !== "attach" && isTcpBackend(group.controller.options);
            const prepared = {
                ...debugConfig,
                ...serverOptions,
                ...(tcp ? { __emberprobeBackendKind: "tcp" } : {})
            };
            const member = group.reserve(
                workspace,
                {
                    ...group.controller.options,
                    ...serverOptions,
                    executable,
                    probe,
                    target,
                    transport: cfg.get("transport", "auto"),
                    rtos,
                    targetName: serverOptions.targetName
                },
                debugConfig.request,
                debugStartupTimeoutMs(prepared)
            );
            return {
                ...prepared,
                gdbTarget: member.connection,
                targetName: member.target,
                __emberprobeManagedToken: member.token,
                ...(debugConfig.request !== "attach" && requiresFlashBounds(target)
                    ? { __emberprobeFlashBounds: true }
                    : {})
            };
        } catch (error) {
            if (created) {
                await this.stopManagedServer();
                await this.restoreSampling();
            }
            throw error;
        }
    }
    async failGroupedCore(token, message) {
        const group = this.managedGroup;
        const member = group?.members.get(token);
        if (!member || member.failing) return;
        member.failing = true;
        member.lifecycle.clear({ kind: "failed", message });
        this.host._postLive({ type: "liveError", message });
        try {
            if (member.session) {
                let stopTimer;
                try {
                    await Promise.race([
                        this._vscode.debug.stopDebugging(member.session),
                        new Promise((resolve) => {
                            stopTimer = setTimeout(resolve, 2000);
                        })
                    ]);
                } finally {
                    clearTimeout(stopTimer);
                }
                await this.host._debugBridge.waitForState(() => this.terminatedSessionIds.has(member.session.id), 2000);
            }
        } finally {
            // A wedged adapter can hang stopDebugging or time out the terminate wait, and
            // member.failing already blocks any retry. Dropping the member regardless is what
            // frees the group's probe lease; skipping it wedges the probe until window reload.
            await group.release(token);
        }
        await this.closeStoppedGroup(group);
    }
    // A failing core and its session's terminate event can both observe the group stop; they share one teardown
    // so OpenOCD is stopped and sampling restored exactly once, and both resolve only after it finishes.
    closeStoppedGroup(group) {
        if (this._groupClosing?.group === group) return this._groupClosing.promise;
        if (!group.stopped || this.managedGroup !== group) return Promise.resolve();
        const promise = (async () => {
            await this.stopManagedServer();
            await this.restoreSampling();
        })().finally(() => {
            if (this._groupClosing?.promise === promise) this._groupClosing = null;
        });
        this._groupClosing = { group, promise };
        return promise;
    }
    async handleSharedServerExit(error) {
        const group = this.managedGroup;
        if (!group) return;
        await Promise.all([...group.members.keys()].map((token) => this.failGroupedCore(token, error.message)));
    }
    clearStartupWatchdog(outcome) {
        this.lifecycle.clear(outcome);
    }
    _notifyRttIfStartupReady(wasPending) {
        if (wasPending && !this.lifecycle?.pending && this.managedServer?.ready) this.host._rtt?.onSessionsChanged();
    }
    markStartupReady(session) {
        const wasPending = !!this.lifecycle?.pending;
        this.lifecycle?.markInitialized(session, this.matchesManagedSession(session));
        this._notifyRttIfStartupReady(wasPending);
    }
    findManagedSession(session) {
        const managedId = this.managedSessionId;
        const candidates = [
            session,
            this.lifecycle?.session,
            managedId ? this.host._debugBridge?.allSessions?.get(managedId) : null
        ];
        return (
            candidates.find(
                (candidate) =>
                    typeof candidate?.id === "string" &&
                    isSupportedDebugSession(candidate) &&
                    this.matchesManagedSession(candidate) &&
                    (!managedId || candidate.id === managedId)
            ) || null
        );
    }
    async handleStartupFailure(session, message) {
        const externalService = this._externalService();
        if (externalService?.active) {
            this.reportStartupFailure(message);
            const externalSession = this.findManagedSession(session);
            if (externalSession) {
                let stopTimer;
                try {
                    await Promise.race([
                        Promise.resolve(this._vscode.debug.stopDebugging(externalSession)).catch(() => {}),
                        new Promise((resolve) => {
                            stopTimer = setTimeout(resolve, 2000);
                        })
                    ]);
                } finally {
                    clearTimeout(stopTimer);
                }
                this.host._debugBridge.detach(externalSession);
            }
            this.clearStartupWatchdog({ kind: "failed" });
            await externalService.finish(externalSession);
            return;
        }
        if (this.startupFailureCleanedUp) return;
        this.startupFailureCleanedUp = true;
        const targetSession = this.findManagedSession(session);
        this.reportStartupFailure(message);
        try {
            if (targetSession) {
                if (targetSession.id) this.terminatedSessionIds?.add(targetSession.id);
                let stopTimer;
                try {
                    await Promise.race([
                        Promise.resolve(this._vscode.debug?.stopDebugging?.(targetSession)).catch(() => false),
                        new Promise((resolve) => {
                            stopTimer = setTimeout(() => resolve(false), 2000);
                        })
                    ]);
                } catch {
                    /* The adapter may already have exited. */
                } finally {
                    clearTimeout(stopTimer);
                }
                this.host._debugBridge?.detach(targetSession);
                this.host._debugReadPlanKey = "";
                this.host._runtimeSampleHold?.reset();
            }
            if (typeof this.stopManagedServer === "function") await this.stopManagedServer();
            if (typeof this.restoreSampling === "function") await this.restoreSampling();
        } finally {
            if (!this.managedServer) {
                if (this.starting) this.startLease?.release();
                this.serverLease?.release();
            }
            this.commandPending = false;
            this.host._postProbeOperationStatus();
        }
    }
    reportStartupFailure(failure) {
        if (this.startupErrorReported) return;
        this.startupErrorReported = true;
        const cmd = this._startupCmd || "mcu-vscode.debug";
        if (failure && typeof failure === "object") {
            let error = failure;
            if (failure.i18nKey === "live.probeDisconnected") {
                const serialized = serializeError(failure);
                delete serialized.i18nKey;
                delete serialized.i18nParams;
                error = Object.assign(new Error(serialized.message), serialized);
            }
            this.host._notices.notify("flash", cmd, {
                level: "error",
                titleKey: COMMAND_FAILURE_TITLES[cmd],
                error
            });
        } else {
            this.host._notices.notify("flash", cmd, {
                level: "error",
                titleKey: COMMAND_FAILURE_TITLES[cmd],
                message: failure || this.host._t("msg.debugStartFailed")
            });
        }
        this.clearStartupWatchdog({ kind: "failed" });
    }
    async recoverStartupTimeout() {
        const session = this.findManagedSession();
        const timeoutMs = this.lifecycle?.timeoutMs || DEBUG_STARTUP_TIMEOUT_MS;
        this.host._postConsumerStatuses(
            {
                mode: "debug-start-failed",
                key: "live.debugStartTimeout",
                source: "none",
                canRead: false,
                canWrite: false
            },
            true
        );
        const timeoutMessage = this.host._t("msg.debugStartTimeout", { seconds: timeoutMs / 1000 });
        await this.handleStartupFailure(session, timeoutMessage);
    }
    _degradedI18nKey(server) {
        const backendId = server?.options?.backendId || server?.backendId;
        const facetKey = backendId
            ? this._router().getBackend?.(backendId)?.facets?.debug?.capabilities?.degradedI18nKey
            : null;
        return (
            server?.capabilities?.degradedI18nKey ||
            facetKey ||
            serverPolicyFor(server).degradedI18nKey ||
            "live.debugTclDegraded"
        );
    }
    reportRuntimeDegraded(server, error) {
        if (this.managedServer !== server) return;
        const source = server.options?.backendId || server.backendId || this._router().activeBackend().id;
        this.host._postConsumerStatuses(
            {
                mode: "debug-running-degraded",
                key: error?.i18nKey || this._degradedI18nKey(server),
                params: error?.i18nParams,
                source,
                canRead: false,
                canWrite: false,
                snapshotReady: false,
                message: error?.message,
                diagnostic: serializeError(error)
            },
            true
        );
    }
    handleTargetState(event) {
        if (!event?.session || !this.managedSessionId || event.session.id !== this.managedSessionId) return;
        if (this.runtimeResumeTimer) clearTimeout(this.runtimeResumeTimer);
        this.runtimeResumeTimer = null;
        const server = this.managedServer;
        if (!server || server.capabilities?.runtimeRead === false) return;
        const suspendsRtt = serverPolicyFor(server).rttNeedsTransitionSuspend === true;
        if (suspendsRtt) {
            const changingRtt = event.state === "transition" && ["reset", "repl"].includes(event.transition);
            if (changingRtt) this.host._rtt?.suspendForDebugTransition?.(server);
            server.invalidateTarget?.(!changingRtt);
            if (!changingRtt && event.transition === "repl") this.host._rtt?.resumeAfterDebugTransition?.(server);
        } else server.invalidateTarget?.();
        server.setSamplingEnabled(false);
        if (event.state !== "continued") return;
        const source = server.options?.backendId || server.backendId || this._router().activeBackend().id;
        if (event.transition && !["continue", "repl"].includes(event.transition)) return;
        const epoch = event.epoch;
        this.runtimeResumeTimer = setTimeout(() => {
            this.runtimeResumeTimer = null;
            if (
                !this.managedServer ||
                this.managedServer !== server ||
                this.host._debugBridge.paused ||
                this.host._debugBridge.replBusy ||
                this.host._debugBridge.stopEpoch !== epoch ||
                !this.host._sampling.intent
            )
                return;
            try {
                const activeSource = server.options?.backendId || server.backendId || this._router().activeBackend().id;
                const allowed = this.host._sampling.configureManagedRuntimeWatch();
                if (!allowed.length) {
                    this.host._postConsumerStatuses({
                        mode: "debug-running-waiting",
                        key: "live.needVar",
                        source: activeSource,
                        canRead: false,
                        canWrite: false,
                        snapshotReady: false
                    });
                    return;
                }
                const enabled = this.host._samplingCoordinator.setRuntimeEnabled(
                    server,
                    this.host._sampling.intent,
                    this.host._debugBridge
                );
                this.host._postConsumerStatuses({
                    mode: enabled ? "debug-running-sampling" : "debug-running-degraded",
                    key: enabled ? "live.debugRuntimeSampling" : this._degradedI18nKey(server),
                    source: activeSource,
                    canRead: enabled,
                    canWrite: enabled && server.capabilities?.write !== false,
                    guardedWrite: server.capabilities?.guardedWrite === true,
                    snapshotReady: enabled,
                    intentEnabled: true,
                    running: true
                });
            } catch (error) {
                server.setSamplingEnabled(false);
                this.host._postConsumerStatuses(
                    {
                        mode: "debug-running-degraded",
                        key:
                            error.i18nKey ||
                            (error.code === "LIVE_READ_BUDGET_EXCEEDED"
                                ? "live.runtimeBudgetExceeded"
                                : "live.runtimeAddressRejected"),
                        source,
                        canRead: false,
                        canWrite: false,
                        snapshotReady: false,
                        message: error.message
                    },
                    true
                );
            }
        }, 150);
    }
    async externalSettingsChanged() {
        await this._externalService()?.releaseIfDisabled();
    }
    async prepareExternal(folder, config) {
        if (!this._vscode.workspace.isTrusted) throw new Error("Debugging requires a trusted workspace");
        const router = this._router();
        const externalBackend = this._externalBackend(config);
        const externalDebugFacet = externalBackend?.facets?.debug;
        const externalService = externalDebugFacet?.service?.() || this.host._externalDebug;
        if (!externalDebugFacet || !externalService) {
            throw Object.assign(new Error("External GDB backend is not registered"), {
                code: "BACKEND_UNSUPPORTED"
            });
        }
        const connection = externalDebugFacet.resolveSettings(folder);
        if (this.commandPending || this.starting || this.managedServer || this.host._debugBridge.hasAnySession)
            throw Object.assign(new Error("Stop the active debug session before external attach"), {
                code: "PROBE_BUSY"
            });
        if (this.host._connectedProbes.driverSwitching)
            throw Object.assign(new Error("Wait for the driver operation before external attach"), {
                code: "PROBE_DRIVER_BUSY"
            });
        this.commandPending = true;
        this.host._postProbeOperationStatus();
        let reserved = false;
        try {
            const validated = validateDebugConfiguration(
                {
                    ...config,
                    executable: config.executable || this.host._context.workspaceState.get(CACHE_KEYS.elfPath)
                },
                folder,
                router
            );
            if (!validated.executable) throw new Error("A valid ELF executable is required");
            const tools = await this._modules.ensureDebugTools(
                this._vscode,
                folder,
                this.host._context.workspaceState,
                (key) => this.host._t(key),
                undefined,
                validated
            );
            if (!tools) return undefined;
            const own = frontendConfiguration(this._vscode, folder.uri);
            const pretty = resolvePrettyPrinting(
                validated,
                {
                    prettyPrintingMode: configuredPrettyPrintingMode(own),
                    prettyPrinterFiles: own.get("prettyPrinterFiles", [])
                },
                validated.cwd || folder.uri.fsPath
            );
            const svd = cleanWindowsPath(validated.svdFile || (await this.host._svdManager.pathForDebug(folder)));
            const rtos = resolveRtos(validated, own.get("rtos", ""));
            if (externalBackend.resolveCapabilities?.({ folder })?.attachDebug?.state !== "available")
                throw new Error("External GDB was disabled during startup");
            const stoppedAgent = this.host._agentOps.stopReadIfRunning();
            if (stoppedAgent) await stoppedAgent;
            const rttYielded = this.host._rtt?.yieldForRestart("externalDebug");
            if (rttYielded) await rttYielded;
            if (this.host._sampling.inUse) await this.host._sampling.stop({ preserveIntent: true });
            this.host._debugBridge.setWorkspace(folder);
            // Freeze settings read at entry. No probe detection or extra TCP readiness connection.
            const reservation = await externalService.reserve(folder.uri.fsPath, connection);
            reserved = true;
            const caps = externalDebugFacet.capabilities || {};
            const result = {
                ...validated,
                ...tools,
                ...pretty,
                cwd: validated.cwd || folder.uri.fsPath,
                gdbTarget: reservation.gdbTarget,
                __emberprobeExternalMode: reservation.mode,
                __emberprobeManagedToken: reservation.token,
                __emberprobeCapabilities: {
                    dataBreakpoints: caps.dataBreakpoints !== false,
                    rtos: caps.rtos !== false,
                    supportsRestart: caps.supportsRestart === true,
                    preProgrammedByServer: caps.preProgrammedByServer === true
                },
                rtos,
                ...(svd ? { svdFile: svd } : {})
            };
            this.armStartupWatchdog();
            return addPeripheralViewerSvd(result, cleanWindowsPath(result.svdPath) || svd);
        } catch (error) {
            if (reserved) await externalService.finish();
            throw error;
        } finally {
            this.commandPending = false;
            this.host._postProbeOperationStatus();
        }
    }
    async prepareProbe(folder, interactive = true) {
        this.host._connectedProbes.assertDriverIdle();
        this.host._debugBridge.setWorkspace(folder || this.host._commandContext().folder);
        // A session that ended with an unconfirmed OpenOCD exit leaves its server reachable; retry
        // the stop here so that one slow exit does not block every later debug start.
        if (this.managedServer?.state === "stop-failed" && !this.managedGroup) await this.stopManagedServer();
        if (this.managedServer) {
            throw Object.assign(new Error("The debug probe is owned by an EmberProbe managed debug session"), {
                code: "PROBE_BUSY"
            });
        }
        this.host._probeCoordinator?.assertAvailable(
            "debugStart",
            interactive ? ["agentRead", "rtt", "liveWatch", "liveStart"] : ["rtt"]
        );
        const agentStopped = this.host._agentOps.stopReadIfRunning();
        if (agentStopped) await agentStopped;
        // RTT releases its probe hold and re-attaches to the managed debug server once it is ready.
        const rttYielded = this.host._rtt?.yieldForRestart("debug");
        if (rttYielded) await rttYielded;
        // A sampling lease may have been acquired while RTT detached.
        if (!interactive) this.host._probeCoordinator?.assertAvailable("debugStart");
        if (this.host._sampling.inUse) {
            const stopped = this.host._sampling.stop({ preserveIntent: true });
            if (stopped) await stopped;
            this.host._postConsumerStatuses({
                mode: "debug-running-waiting",
                key: "live.debugWaiting",
                source: "dap",
                canRead: false,
                canWrite: false,
                snapshotReady: false
            });
        } else if (this.host._sampling.intent) {
            this.host._postConsumerStatuses({
                mode: "debug-running-waiting",
                key: "live.debugWaiting",
                source: "dap",
                snapshotReady: false
            });
        }
    }
    handleSessionStart(session) {
        if (!session || !isSupportedDebugSession(session)) return;
        if (this.terminatedSessionIds.has(session.id)) return;
        this._externalService()?.bind(session);
        const grouped = this.managedGroup?.bind(session);
        if (this.lifecycle.pending && this.matchesManagedSession(session)) this.lifecycle.session = session;
        this.host._debugReadPlanKey = debugReadPlanKey(this.host._sampling.activeReadPlan());
        // In multi-root workspaces the session belongs to VS Code's actual debug folder, not the folder of the cached
        // ELF.
        this.host._debugBridge.setWorkspace(session.workspaceFolder || this.host._commandContext().folder);
        if (
            session.configuration?.__emberprobeManagedToken &&
            session.configuration.__emberprobeManagedToken === this.managedToken &&
            this.managedServer
        ) {
            this.managedSessionId = session.id;
            if (session.configuration.__emberprobeRuntimeCheck) this.host._firmwareRecord?.beginRuntime(session.id);
            this.managedServer.invalidateTarget?.(
                serverPolicyFor(this.managedServer).rttNeedsTransitionSuspend === true
            );
            this.managedServer.setSamplingEnabled(false);
        }
        this.host._debugBridge.attach(session);
        if (grouped) {
            this.managedServer.invalidateTarget?.();
            this.managedServer.setSamplingEnabled(false);
        }
        this.host._samplingCoordinator?.setDebugIntent(this.host._debugBridge, this.host._sampling.intent);
    }
    handleAdapterMessage(session, message) {
        this.host._sidebarDataBreakpoints?.adapterMessage(session, message);
        const externalService = this._externalService();
        void externalService?.message(session, message).catch(console.error);
        if (
            message?.type === "event" &&
            message.event === "emberprobe.firmwareConsistency" &&
            session?.id &&
            session.id === this.managedSessionId &&
            this.managedToken &&
            session.configuration?.__emberprobeManagedToken === this.managedToken &&
            session.configuration.__emberprobeRuntimeCheck &&
            !this.terminatedSessionIds.has(session.id)
        ) {
            this.host._firmwareRecord?.observeRuntime(session.id, message.body);
        }
        const isExternal = this._isExternalSession(session);
        if (
            message?.type === "event" &&
            message.event === "emberprobe.firmwareLoaded" &&
            !isExternal &&
            this.matchesManagedSession(session)
        ) {
            const { cwd, executable } = session.configuration || {};
            void this.host._firmwareRecord
                ?.recordDebugLaunch(
                    executable && path.resolve(cwd || "", executable),
                    message.body,
                    this.managedServer?.options
                )
                .catch((error) => console.error("Unable to record debug firmware:", error));
        }
        if (this.managedGroup?.match(session)) {
            this.managedGroup.message(session, message);
            this.host._debugBridge.handleMessage(session, message);
            return;
        }
        const matches = this.matchesManagedSession(session);
        if (message?.type === "response" && ["launch", "attach"].includes(message.command) && matches) {
            if (!message.success) {
                const errorMsg = message.message || message.body?.error?.format;
                if (isExternal) this.clearStartupWatchdog({ kind: "failed" });
                else this.reportStartupFailure(errorMsg);
            } else {
                const wasPending = !!this.lifecycle?.pending;
                this.lifecycle?.markLaunchResponse(session, matches, true);
                this._notifyRttIfStartupReady(wasPending);
                if (
                    !this.terminatedSessionIds.has(session.id) &&
                    !isExternal &&
                    shouldRecordServerSuccess(this.managedServer)
                ) {
                    void this.host._probeConnectionService.recordSuccess(this.managedServer?.options);
                }
            }
        }
        if (message?.type === "event" && message.event === "initialized") this.markStartupReady(session);
        this.host._debugBridge.handleMessage(session, message);
        if (
            matches &&
            message?.type === "response" &&
            message.command === "restart" &&
            serverPolicyFor(this.managedServer).rttNeedsTransitionSuspend === true
        )
            this.host._rtt?.resumeAfterDebugTransition?.(this.managedServer);
    }
    handleAdapterRequest(session, message) {
        void this._externalService()?.request(session, message).catch(console.error);
        this.host._debugBridge.handleRequest(session, message);
    }
    // VS Code clears activeDebugSession only after the terminate event, so a session already torn down here
    // must not keep reporting the probe as busy.
    liveSession() {
        const session = this._vscode.debug.activeDebugSession;
        return session && !this.terminatedSessionIds?.has(session.id) ? session : null;
    }
    // Detaching a session settles the Agent's debug.stop wait before OpenOCD has exited; this.host resolves once the
    // session's probe lease is released, or rejects when the server exit cannot be confirmed.
    sessionReleased(session) {
        return this.sessionReleases?.get(session?.id);
    }
    async handleSessionTerminate(session) {
        if (!session || !isSupportedDebugSession(session)) return;
        if (this.terminatedSessionIds.has(session.id)) return;
        this.terminatedSessionIds.add(session.id);
        this.host._firmwareRecord?.endRuntime?.(session.id);
        const released = this._releaseTerminatedSession(session);
        // A failed release stays recorded so a concurrent debug.stop still reports it.
        this.sessionReleases?.set(session.id, released);
        const restore = await released;
        this.sessionReleases?.delete(session.id);
        if (restore) await this.restoreSampling();
    }
    // Returns whether sampling should be restored after the probe has been released.
    async _releaseTerminatedSession(session) {
        const externalService = this._externalService();
        if (externalService?.matches(session)) {
            this.clearStartupWatchdog({ kind: "terminated" });
            this.host._debugBridge.detach(session);
            await externalService.finish(session);
            this.host._sampling.intent = false;
            this.host._debugBridge.setIntent(false);
            return false;
        }
        const group = this.managedGroup;
        const member = group?.match(session);
        if (member) {
            this.host._debugBridge.detach(session);
            await group.release(member.token);
            await this.closeStoppedGroup(group);
            return false;
        }
        if (
            this.lifecycle.pending &&
            (this.lifecycle.session?.id === session.id || this.matchesManagedSession(session))
        ) {
            this.clearStartupWatchdog({ kind: "terminated" });
        }
        const managed = !!this.managedSessionId && session.id === this.managedSessionId;
        this.host._debugBridge.detach(session);
        if (this.host._debugBridge.hasSession) return false;
        this.host._debugReadPlanKey = "";
        this.host._runtimeSampleHold?.reset();
        if (managed) await this.stopManagedServer();
        return true;
    }
    handleAdapterExit(session) {
        if (!session || !isSupportedDebugSession(session)) return;
        const managedStartup =
            this.lifecycle.pending &&
            (this.lifecycle.session?.id === session.id || this.matchesManagedSession(session));
        if (!managedStartup && !this.host._debugBridge.hasAnySession && !this.managedGroup?.match(session)) return;
        return this.handleSessionTerminate(session);
    }
    async restoreSampling() {
        if (this.host._shutdownPromise) return;
        if (this._externalService()?.held) return;
        if (this.managedGroup?.members.size) return;
        if (this.host._debugBridge.hasAnySession) {
            this.host._postConsumerStatuses(this.host._debugBridge.status());
            return;
        }
        if (this.managedServer) await this.stopManagedServer();
        if (!this.host._sampling.intent) {
            this.host._postConsumerStatuses({ mode: "stopped", key: "sb.stopped", source: "none" });
            return;
        }
        this.host._postConsumerStatuses({
            mode: "restoring",
            key: "live.restoring",
            source: this._router().activeBackend().id,
            canRead: false,
            canWrite: false
        });
        await new Promise((resolve) => setTimeout(resolve, 350));
        if (!this.host._sampling.intent || this.host._debugBridge.hasAnySession) return;
        try {
            await this.host._sampling.start(undefined, this.host._sampling.intervalMs, "restore");
        } catch (error) {
            this.host._postConsumerStatuses({ mode: "restore-failed", ...toUiError(error), source: "none" }, true);
        }
    }
    // Background GDB start for a workspace that has already chosen firmware; see services/gdbWarmup.js.
    cancelGdbWarmup() {
        if (this.gdbWarmupTimer !== null) this.clock.cancel(this.gdbWarmupTimer);
        this.gdbWarmupTimer = null;
    }

    scheduleGdbWarmup(delayMs = 0) {
        this.cancelGdbWarmup();
        this.gdbWarmupTimer = this.clock.schedule(async () => {
            this.gdbWarmupTimer = null;
            // Workspace settings choose the executable, so an untrusted workspace never runs it.
            if (this.host._shutdownPromise || !this._vscode.workspace.isTrusted) return;
            if (!this.host._context.workspaceState.get(CACHE_KEYS.elfPath)) return;
            const { folder } = this.host._commandContext();
            if (!folder) return;
            try {
                const tools = await this._modules.findWarmupDebugTools(
                    this._vscode,
                    folder,
                    this.host._context.workspaceState
                );
                if (tools && !this.host._shutdownPromise && this._vscode.workspace.isTrusted)
                    void this.gdbWarmup.warm(tools.gdbPath);
            } catch (error) {
                console.error("GDB warm-up skipped:", error);
            }
        }, delayMs);
        this.gdbWarmupTimer.unref?.();
    }
}

module.exports = { DebugLaunch };
