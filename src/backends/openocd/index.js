"use strict";
const { frontendConfiguration } = require("../../services/frontendSettings");

const { HARDWARE_FEATURES, backendError, normalizeConnectionIdentity, normalizeEndpoint } = require("../contract");
const { OpenOcdRttTransport } = require("./rttTransport");
const { CACHE_KEYS } = require("../../cacheKeys");
const { writeConnectionIdentity } = require("../../writeAuthorization");
const { flashSpeedKhz, requiresFlashBounds } = require("../../hardware/openocdFlash");
const { createOpenOcdAgentFlashHandlers } = require("../../hardware/openocdFlashExec");
const { isTcpBackend } = require("../../hardware/probeSpeedPolicy");
const { OPENOCD_SAMPLING_LIMITS, clampSamplingIntervalMs } = require("../../samplingFrequency");
const openocdScripts = require("../../openocdScripts");
const {
    normalizeAdapterSpeed,
    normalizeCmsisDapQuirk,
    normalizeDapPowerDownOnExit,
    normalizeOpenOcdFlashPreset
} = require("../../hardware/probeConnection");
const { detectWorkspace } = require("../../autoDetect");
const { prepareOpenOcdDeploymentIdentity } = require("./deployment");
const { checkStldr } = require("./loaderCapability");
const { createOpenOcdDriverFacet } = require("./driver");
const { createOpenOcdChipInfoFacet } = require("./chipInfo");
const { deploymentError } = require("../../deployment/schema");
const { openOcdPreflight } = require("../../hardware/flashCommon");
const { diagnosticForError } = require("../../agent/client");

const OPENOCD_SETTING_KEYS = Object.freeze([
    "openocdPath",
    "transport",
    "adapterSpeedKhz",
    "cmsisDapQuirk",
    "dapPowerDownOnExit",
    "openocdFlashPreset",
    "samplingAdapterSpeedKhz"
]);

function createOpenOcdDiscoveryFacet(host, currentConfig, vscode) {
    return {
        async listPassiveProbes({ activeBackendId, systemInventory, systemInventoryPromise }) {
            if (activeBackendId && activeBackendId !== "openocd") return [];
            if (systemInventoryPromise) {
                const scanned = await systemInventoryPromise;
                return scanned?.inventory ?? scanned;
            }
            return systemInventory || { available: true, devices: [] };
        },
        async scanTargets({ params, interactive, context, assertCurrent, withLease, connected, unavailable }) {
            const service = host._probeConnectionService;
            const state = host._context.workspaceState;
            const target = state.get(CACHE_KEYS.mcuCore) || "";
            if (!target) return unavailable("CONFIG_INCOMPLETE");
            if (!service?.identifyTarget) return unavailable("PROBE_TARGET_SCAN_UNAVAILABLE");
            if (connected.driverSwitching) return unavailable("PROBE_DRIVER_BUSY");
            if (host._probeCoordinator.anyActive()) return unavailable("PROBE_BUSY");
            const { inventory } = await connected.inventory().scan();
            assertCurrent();
            const view = connected.view(inventory);
            // A custom interface script opens its own device; that script shows only the selected one.
            const scriptChooses = view.state === "script";
            const listed = scriptChooses ? view.devices.filter((device) => device.selected) : view.devices;
            const devices = new Map((inventory?.devices || []).map((device) => [device.id, device]));
            const probes = listed.flatMap((device) => {
                if (params.deviceId !== undefined && params.deviceId !== device.id) return [];
                const probe = scriptChooses || device.matchesDebugger ? view.debugger : device.defaultConfig;
                if (!probe || !devices.has(device.id) || !(scriptChooses || device.selectable)) return [];
                const probeSerial = scriptChooses ? "" : device.trustedSerial || "";
                return [{ device: devices.get(device.id), probe, probeSerial }];
            });
            if (!probes.length) return unavailable("NO_ELIGIBLE_PROBES");
            if (host._probeCoordinator.anyActive()) return unavailable("PROBE_BUSY");
            const configuredPath = () => currentConfig().get("openocdPath", "openocd");
            const configured = configuredPath();
            const executable = await host._resolveOpenOcdPath(configured, interactive);
            assertCurrent();
            if (!executable) return unavailable("OPENOCD_NOT_READY");
            if (context?.aborted) return unavailable("PROBE_TARGET_SCAN_CANCELLED");
            if (
                state.get(CACHE_KEYS.mcuCore) !== target ||
                (state.get(CACHE_KEYS.debugger) || "") !== view.debugger ||
                configuredPath() !== configured
            )
                return unavailable("PROBE_CONFIGURATION_CHANGED");

            return withLease(async () => {
                const readings = await service.readListedTargets(probes, {
                    executable,
                    target,
                    cwd: host._commandContext().cwd,
                    assertCurrent
                });
                return { target, readings };
            });
        },
        async discoverProject(projectRoot = undefined) {
            const [projects, scripts] = await Promise.all([
                host._cubemxConfiguration.projectChoices(),
                host._availableOpenOcdScripts(false)
            ]);
            const result = await detectWorkspace(vscode, {
                projectRoot,
                ioc: projectRoot ? undefined : projects.iocPath,
                mcu: host._context.workspaceState.get(CACHE_KEYS.mcuCore) || "",
                targets: scripts.targets,
                interfaces: scripts.interfaces,
                detectProbe: () => host._probeConnectionService.detectProbe()
            });
            return { ...projects, ...result };
        },
        async prepareConnection(request, interactive = false) {
            return host._probeConnectionService.prepare(request, interactive);
        },
        async discoverEndpoints() {
            const resolved = host._resolvedProbeConnection;
            const id = resolved?.selectionIdentity;
            if (id?.kind !== "tcp" || !id.endpoint) return [];
            return [
                normalizeEndpoint({
                    transportKind: "tcp",
                    endpoint: id.endpoint,
                    discoverySource: "script",
                    serial: resolved.probeSerial || undefined,
                    label: resolved.probe || "OpenOCD TCP",
                    family: resolved.profile?.family || undefined
                })
            ];
        },
        listWorkspaceScripts: () => host._availableOpenOcdScripts(),
        async listTargets() {
            const configured = currentConfig().get("openocdPath", "openocd");
            const executable = await host._resolveOpenOcdPath(configured);
            return executable ? openocdScripts.discoverTargetConfigs(executable) : [];
        },
        async listInterfaces() {
            const configured = currentConfig().get("openocdPath", "openocd");
            const executable = await host._resolveOpenOcdPath(configured);
            return executable ? openocdScripts.discoverInterfaceConfigs(executable) : [];
        },
        readTargetIdentity(request) {
            return host._probeConnectionService.readTargetIdentity(request);
        },
        rebindTarget(probe, target, identity) {
            return host._probeConnectionService.rebindTarget(probe, target, identity);
        },
        acceptTargetMismatch() {
            return host._probeConnectionService.acceptTargetMismatch();
        }
    };
}

function createOpenOcdSamplingFacet(host, currentConfig, sessionCtor) {
    return {
        workerFactoryId: "openocd",
        deferTemporaryTclPort: true,
        limits() {
            return OPENOCD_SAMPLING_LIMITS;
        },
        /**
         * @param {any} connection
         * @param {{ fromOverlay?: boolean, assertActive?: () => void }} [ctx]
         */
        async finalizeTemporaryOptions(connection, { fromOverlay = false, assertActive = undefined } = {}) {
            const cfg = currentConfig();
            const port = connection.port ?? (await host._resolveTclPort(cfg));
            assertActive?.();
            return {
                ...connection,
                backendId: "openocd",
                port,
                ...(fromOverlay && connection.selectionIdentity?.kind === "usb"
                    ? { adapterSerial: connection.selectionIdentity.serial }
                    : {})
            };
        },
        async prepareTemporaryWriteConnection() {
            const config = host._configurationStore.snapshot();
            const executable = await host._resolveOpenOcdPath(config.openocdPath);
            const probes = host._probeConnectionService;
            const prepared = await probes.prepare({
                executable,
                probe: config.debugger,
                target: config.mcu,
                sampling: true
            });
            const router = host._backendRouter;
            const primary = router?.getBackend?.("openocd") || { id: "openocd" };
            const overlaid =
                typeof router?.resolveTemporaryWriteOverlay === "function"
                    ? await router.resolveTemporaryWriteOverlay(primary, prepared)
                    : null;
            return writeConnectionIdentity(overlaid || prepared);
        },
        async applyFallbackContext(overlayFallback, ctx = {}) {
            const reused = overlayFallback?.reusedOptions;
            if (!reused) return null;
            const cfg = currentConfig();
            const port = reused.port ?? (await host._resolveTclPort(cfg));
            ctx.assertActive?.();
            return {
                ...reused,
                backendId: "openocd",
                limits: OPENOCD_SAMPLING_LIMITS,
                port,
                ...(overlayFallback.extraOptions || {})
            };
        },
        async prepareOptions(ctx) {
            const cfg = currentConfig();
            const debuggerCfg =
                ctx.probe ||
                host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                (await host._probeConnectionService.resolveProbe());
            const mcuCore = ctx.target || host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            if (!debuggerCfg || !mcuCore) {
                throw Object.assign(new Error(host._t("live.needConfig")), {
                    code: "CONFIG_INCOMPLETE",
                    i18nKey: "live.needConfig"
                });
            }
            const executable = await host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
            ctx.assertActive?.();
            if (!executable) {
                throw Object.assign(new Error(host._t("live.notReady")), {
                    code: "OPENOCD_NOT_READY",
                    i18nKey: "live.notReady"
                });
            }
            const { cwd } = host._commandContext();
            const connection = await host._probeConnectionService.prepare(
                { executable, probe: debuggerCfg, target: mcuCore, sampling: true },
                ctx.interactive === true
            );
            ctx.assertActive?.();
            const port = ctx.deferTclPort ? undefined : await host._resolveTclPort(cfg);
            ctx.assertActive?.();
            return {
                backendId: "openocd",
                executable,
                isolated: true,
                transport: cfg.get("transport", "auto"),
                probe: debuggerCfg,
                target: mcuCore,
                ...connection,
                adaptiveAdapterSpeed: ctx.adaptiveAdapterSpeed ?? "sampling",
                cwd,
                port,
                limits: OPENOCD_SAMPLING_LIMITS,
                intervalMs: clampSamplingIntervalMs(
                    ctx.intervalMs,
                    ctx.fallbackIntervalMs ?? 100,
                    OPENOCD_SAMPLING_LIMITS.minIntervalMs,
                    OPENOCD_SAMPLING_LIMITS.maxIntervalMs
                )
            };
        },
        startupNotices(session) {
            const stats = session?.stats?.();
            if (!stats?.dcacheEnabled) return [];
            return [{ key: "live.dcacheEnabled" }];
        },
        createSession(options, handlers, SessionCtor) {
            const Ctor = sessionCtor(SessionCtor);
            return new Ctor(
                { backendId: "openocd", workerFactoryId: "openocd", limits: OPENOCD_SAMPLING_LIMITS, ...options },
                handlers
            );
        }
    };
}

function createOpenOcdFlashFacet(host, vscode) {
    const facet = {
        supportsAgentFlash: true,
        supportsExternalDeployment: true,
        checkExternalLoader: (executable) => checkStldr(vscode, host._context, undefined, executable),
        prepareDeploymentIdentity: (plan) => prepareOpenOcdDeploymentIdentity(host, plan),
        ...createOpenOcdAgentFlashHandlers(),
        async planAgentFlash(planOptions, { configured, resolveOpenOcd, check, listProbes }) {
            let resolvedOpenOcdPath = "";
            let resolveDiagnostic = null;
            try {
                resolvedOpenOcdPath = await resolveOpenOcd(configured.openocdPath);
            } catch (error) {
                resolveDiagnostic = diagnosticForError(error, { operation: "openocd.launch" });
            }
            const plan = await openOcdPreflight(
                planOptions.workspace,
                { ...configured, resolvedOpenOcdPath },
                resolveDiagnostic,
                planOptions,
                { listProbes, checkOpenOcd: check }
            );
            return { backend: "openocd", ...plan };
        },
        async prepareDownload({ elfPath, cwd, config, assertActive, assertOperationCurrent, deployment = undefined }) {
            const configuredExecutable = config.get("openocdPath", "openocd");
            const executable = await host._resolveOpenOcdPath(configuredExecutable);
            if (!executable) return { warnKey: "notice.openocdRequired" };
            if (deployment?.plan?.loader) {
                const supported = await facet.checkExternalLoader(executable);
                if (!supported) throw deploymentError("deployment.externalBackend");
            }
            const debuggerCfg =
                deployment?.identity?.probe ||
                host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                (await host._probeConnectionService.resolveProbe());
            const mcuCore = deployment?.identity?.script || host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            if ((!elfPath && !deployment) || !debuggerCfg || !mcuCore) return { warnKey: "msg.configIncomplete" };
            let connection;
            return {
                options: {
                    executable,
                    backend: "openocd",
                    elf: elfPath,
                    transport: config.get("transport", "auto"),
                    probe: debuggerCfg,
                    target: mcuCore,
                    ...(deployment ? { deployment } : {}),
                    prepare: async () => {
                        assertOperationCurrent?.();
                        if (deployment) {
                            const current = host._probeConnectionService.getConfig();
                            if (
                                current.mcu !== mcuCore ||
                                (current.debugger && current.debugger !== debuggerCfg) ||
                                (current.transport || "auto") !== deployment.identity.transport
                            )
                                throw deploymentError("deployment.changed");
                        }
                        connection = await host._probeConnectionService.prepare(
                            { executable, probe: debuggerCfg, target: mcuCore },
                            !deployment
                        );
                        assertOperationCurrent?.();
                        return connection;
                    },
                    onDownloaded: (image) => {
                        const conn = image.connection || { ...connection, probe: debuggerCfg, target: mcuCore };
                        if (deployment) {
                            return host._firmwareRecord.recordDeployment({ plan: deployment.plan, connection: conn });
                        }
                        return host._firmwareRecord.record({ ...image, connection: conn });
                    },
                    assertActive,
                    cwd
                },
                onComplete: async () => {
                    if (connection && !host._downloadLease?.released)
                        await host._probeConnectionService.recordSuccess(connection);
                    await deployment?.onSuccess?.();
                }
            };
        },
        async download(options, onProgress) {
            return typeof host._flashService.downloadOpenOcd === "function"
                ? host._flashService.downloadOpenOcd(vscode, options, onProgress)
                : host._flashService.download(vscode, options, onProgress);
        },
        /** @param {{ chipInfoService?: any, identity?: any }} [ctx] */
        knownChipUid(ctx = {}) {
            const { chipInfoService, identity } = ctx;
            const prior = chipInfoService?.infoConnection;
            if (!chipInfoService?.info?.uid || !prior) return "";
            const connection = host._probeConnectionService;
            const current = connection?.getConfig?.();
            const selected = identity || connection?.getSuccessfulConnection?.();
            if (
                !selected?.probeSerial ||
                selected.probeSerial !== prior.probeSerial ||
                selected.probe !== prior.probe ||
                (current?.debugger && current.debugger !== prior.probe) ||
                (identity?.script || current?.mcu) !== prior.target ||
                (selected.deviceId && selected.deviceId !== prior.selectionIdentity?.deviceId)
            )
                return "";
            return chipInfoService.info.uid;
        }
    };
    return facet;
}

function createOpenOcdDebugFacet(host, debugControllerCtor, portAllocator) {
    return {
        mode: "gdb-server",
        usesOpenOcd: true,
        capabilities: Object.freeze({
            requiresFlashConfirmationBeforeLaunch: true,
            multicore: true,
            rtos: true,
            dataBreakpoints: true,
            supportsRestart: true,
            runtimeRead: true,
            supportsMonitorCommands: true,
            preProgrammedByServer: false
        }),
        validateConfig(configuration, serverOptions, _rtos, _request) {
            if (configuration?.servertype === "external")
                throw new Error("Use an explicit F5 external attach configuration");
            return serverOptions;
        },
        resolveLaunch(executable, probe, target, transport, scriptsMod = openocdScripts) {
            return scriptsMod.resolveOpenOcdLaunch(executable, probe, target, transport);
        },
        prepareConnection({ executable, probe, target, interactive = true }) {
            return host._probeConnectionService.prepare({ executable, probe, target }, interactive);
        },
        createServer(options, handlers, overrides = {}) {
            const Controller = debugControllerCtor(overrides.OpenOcdDebugController);
            return new Controller({ backendId: "openocd", ...options }, handlers);
        },
        allocatePorts(count, excluded, allocatorOverride) {
            return portAllocator(allocatorOverride)(count, excluded);
        },
        decorateLaunchConfig(debugConfig, serverOptions, target) {
            debugConfig.__emberprobeCapabilities = {
                dataBreakpoints: true,
                rtos: true,
                supportsRestart: true,
                preProgrammedByServer: false
            };
            if (debugConfig.request === "launch" && serverOptions) {
                debugConfig.__emberprobeDownloadSpeedKhz = flashSpeedKhz(serverOptions);
                if (Number(serverOptions.adapterSpeedKhz) > 0) debugConfig.__emberprobeExplicitDownloadSpeed = true;
                if (isTcpBackend(serverOptions)) debugConfig.__emberprobeBackendKind = "tcp";
                if (requiresFlashBounds(target)) debugConfig.__emberprobeFlashBounds = true;
            }
            return debugConfig;
        }
    };
}

function createOpenOcdRttFacet(host, currentConfig, sessionCtor) {
    return {
        transportKind: "tcp",
        deferTclPort: true,
        createTransport(options) {
            return new OpenOcdRttTransport(options);
        },
        inputIdentity(options) {
            const selection = options?.selectionIdentity || {};
            const probeSerial = selection.serial || options?.probeSerial || "";
            const endpoint = selection.endpoint || options?.endpoint || "";
            const anonymous = selection.anonymous === true || options?.anonymous === true;
            return {
                backend: "openocd",
                ...(options?.probe ? { probe: String(options.probe) } : {}),
                ...(probeSerial ? { probeSerial: String(probeSerial) } : {}),
                ...(endpoint ? { endpoint: String(endpoint) } : {}),
                ...(options?.target ? { target: String(options.target) } : {}),
                anonymous
            };
        },
        async finalizeOwnSessionOptions(options) {
            if (options.port !== undefined) return options;
            const port = await host._resolveTclPort(currentConfig());
            return { ...options, port };
        },
        async prepareOwnSessionOptions(ctx) {
            const cfg = currentConfig();
            const debuggerCfg =
                host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                (await host._probeConnectionService.resolveProbe());
            const mcuCore = host._context.workspaceState.get(CACHE_KEYS.mcuCore);
            if (!debuggerCfg || !mcuCore) {
                throw Object.assign(new Error("Select the probe and target before starting RTT"), {
                    code: "CONFIG_INCOMPLETE"
                });
            }
            const executable = await host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
            if (!executable) {
                throw Object.assign(new Error("OpenOCD is not available"), {
                    code: "OPENOCD_NOT_READY"
                });
            }
            const { cwd } = host._commandContext();
            const connection = await host._probeConnectionService.prepare({
                executable,
                probe: debuggerCfg,
                target: mcuCore,
                sampling: true
            });
            const port = ctx.deferTclPort ? undefined : await host._resolveTclPort(cfg);
            return {
                backendId: "openocd",
                executable,
                isolated: true,
                transport: cfg.get("transport", "auto"),
                probe: debuggerCfg,
                target: mcuCore,
                ...connection,
                adaptiveAdapterSpeed: false,
                cwd,
                port,
                intervalMs: 10000
            };
        },
        createOwnSession(options, handlers, SessionCtor) {
            const Ctor = sessionCtor(SessionCtor);
            return new Ctor(
                { backendId: "openocd", workerFactoryId: "openocd", limits: OPENOCD_SAMPLING_LIMITS, ...options },
                handlers
            );
        }
    };
}

/**
 * Wraps the existing OpenOCD runtime, flash, debug server, RTT, chip info, and fault implementations
 * behind the unified hardware backend SPI without changing any runtime behavior.
 * @param {any} host
 * @param {{ vscode: any, ManagedOpenOcdSession?: any, OpenOcdDebugController?: any, allocateDebugPorts?: Function }} modules
 */
function createOpenOcdBackend(host, modules) {
    const { vscode } = modules;
    const currentConfig = () => frontendConfiguration(vscode) || { get: (_k, f) => f };
    const sessionCtor = (override) =>
        override || modules.ManagedOpenOcdSession || require("../../liveWatch").ManagedOpenOcdSession;
    const debugControllerCtor = (override) =>
        override ||
        modules.OpenOcdDebugController ||
        require("../../services/debugServerController").OpenOcdDebugController;
    const portAllocator = (override) =>
        override || modules.allocateDebugPorts || require("../../services/debugServerController").allocateDebugPorts;

    return {
        id: "openocd",
        displayName: "OpenOCD",
        autoDetectDescriptionKey: "sb.autoDetectDesc",
        activationMode: "workspace-selected",
        defaultRecommended: true,
        usesOpenOcdEnvironment: true,
        usesLegacyHealthChannel: true,
        priority: 100,
        transportKinds: ["usb", "tcp"],
        settingKeys: OPENOCD_SETTING_KEYS,
        normalizeSetting(key, value) {
            if (key === "transport") return openocdScripts.normalizeTransport(value);
            if (key === "rtos") return openocdScripts.normalizeRtos(value);
            if (key === "adapterSpeedKhz") return normalizeAdapterSpeed(value);
            if (key === "cmsisDapQuirk") return normalizeCmsisDapQuirk(value);
            if (key === "dapPowerDownOnExit") return normalizeDapPowerDownOnExit(value);
            if (key === "openocdFlashPreset") return normalizeOpenOcdFlashPreset(value);
            return value;
        },
        exclusivity: {
            holdsPhysicalProbe: true,
            persistentHold: false,
            incompatibleWithActive: []
        },

        resolveCapabilities() {
            return Object.fromEntries(
                HARDWARE_FEATURES.map((feature) => [
                    feature,
                    { state: "available", backend: "openocd", providerId: "openocd", reason: null, action: null }
                ])
            );
        },

        configFields() {
            const state = host._context?.workspaceState;
            return [
                {
                    id: "debugger",
                    labelKey: "sb.selectDebugger",
                    value: state?.get(CACHE_KEYS.debugger) || "",
                    required: true,
                    selectCommand: "mcu-vscode.selectDebugger"
                },
                {
                    id: "mcu",
                    labelKey: "sb.selectMcu",
                    value: state?.get(CACHE_KEYS.mcuCore) || "",
                    required: true,
                    selectCommand: "mcu-vscode.selectMcuCore"
                }
            ];
        },

        checkHealth() {
            const status = host._openOcdStatusService?.status;
            if (!status) return null;
            return {
                ...status,
                titleKey: "sb.openocdEnv",
                actions:
                    status.state === "checking" || status.state === "preparing" || status.state === "ready"
                        ? []
                        : [
                              { id: "select", labelKey: "sb.selectPath", primary: true },
                              { id: "check", labelKey: "sb.recheck", primary: false }
                          ]
            };
        },

        async handleHealthAction(action) {
            if (action === "checkEnvironment") return host._openOcdStatusService.checkEnvironment(false);
            return host._handleOpenOcdAction(action);
        },

        connectionIdentity(connection) {
            /** @type {any} */
            const legacy = writeConnectionIdentity(connection);
            const kind = connection?.selectionIdentity?.kind === "tcp" ? "tcp" : "usb";
            return normalizeConnectionIdentity({
                backendId: "openocd",
                transportKind: kind,
                endpoint: connection?.selectionIdentity?.endpoint || undefined,
                probe: legacy.probe,
                probeSerial: legacy.probeSerial,
                deviceId: connection?.deviceId,
                attachmentId: connection?.selectionIdentity?.attachmentId,
                target: legacy.target,
                anonymous: connection?.selectionIdentity?.anonymous === true,
                settingsFingerprint: legacy
            });
        },

        writeConnectionIdentity(options) {
            return writeConnectionIdentity(options);
        },

        assertSessionCurrent(session) {
            if (!session) throw backendError("PROBE_SESSION_MISSING", "No active write session");
            host._probeConnectionService?.assertCurrent?.(session);
        },

        isConnectionCurrent(session) {
            if (!session) return false;
            if (host._probeConnectionService?.isStale?.(session)) return false;
            return !host._probeConnectionService?.settingsChanged?.(session);
        },

        facets: {
            discovery: createOpenOcdDiscoveryFacet(host, currentConfig, vscode),
            sampling: createOpenOcdSamplingFacet(host, currentConfig, sessionCtor),
            flash: createOpenOcdFlashFacet(host, vscode),
            debug: createOpenOcdDebugFacet(host, debugControllerCtor, portAllocator),
            rtt: createOpenOcdRttFacet(host, currentConfig, sessionCtor),
            chipInfo: createOpenOcdChipInfoFacet(host, currentConfig, vscode),
            fault: {
                async validateConfig() {
                    const debuggerCfg =
                        host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                        (await host._probeConnectionService.resolveProbe());
                    const mcuCore = host._context.workspaceState.get(CACHE_KEYS.mcuCore);
                    if (!debuggerCfg || !mcuCore) {
                        throw Object.assign(new Error(host._t("chip.needConfig")), {
                            i18nKey: "chip.needConfig",
                            code: "CONFIG_INCOMPLETE"
                        });
                    }
                    return { debuggerCfg, mcuCore };
                },
                async read(options, functionsProvider) {
                    if (options?.prepareFromWorkspace !== true) {
                        return host._faultService.read(options, functionsProvider);
                    }
                    const cfg = currentConfig();
                    const debuggerCfg =
                        options.probe ||
                        host._context.workspaceState.get(CACHE_KEYS.debugger) ||
                        (await host._probeConnectionService.resolveProbe());
                    const mcuCore = options.target || host._context.workspaceState.get(CACHE_KEYS.mcuCore);
                    if (!debuggerCfg || !mcuCore) {
                        throw Object.assign(new Error(host._t("chip.needConfig")), {
                            i18nKey: "chip.needConfig",
                            code: "CONFIG_INCOMPLETE"
                        });
                    }
                    const executable = await host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
                    if (!executable) {
                        throw Object.assign(new Error(host._t("chip.notReady")), {
                            i18nKey: "chip.notReady",
                            code: "OPENOCD_NOT_READY"
                        });
                    }
                    const cwd = options.cwd ?? host._commandContext().cwd;
                    const probes = host._probeConnectionService;
                    const preparedOptions = {
                        executable,
                        transport: cfg.get("transport", "auto"),
                        probe: debuggerCfg,
                        target: mcuCore,
                        ...(await probes.prepare({ executable, probe: debuggerCfg, target: mcuCore })),
                        cwd
                    };
                    const router = host._backendRouter;
                    const primary = router?.getBackend?.("openocd") || { id: "openocd" };
                    const fallback = () => host._faultService.read(preparedOptions, functionsProvider);
                    if (typeof router?.runWithPreparedTargetOverlay === "function") {
                        return router.runWithPreparedTargetOverlay("fault", primary, preparedOptions, {
                            task: (session) =>
                                host._faultService.read(preparedOptions, functionsProvider, () =>
                                    session.readFaultInfo()
                                ),
                            fallback,
                            assertLease: options.assertLease
                        });
                    }
                    return fallback();
                }
            },
            driver: createOpenOcdDriverFacet(host, currentConfig)
        }
    };
}

module.exports = { createOpenOcdBackend, OPENOCD_SETTING_KEYS };
