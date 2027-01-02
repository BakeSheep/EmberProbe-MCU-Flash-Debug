"use strict";
const { frontendConfiguration } = require("../../services/frontendSettings");

const path = require("path");
const {
    HARDWARE_FEATURES,
    DEFAULT_SAMPLING_LIMITS,
    backendError,
    normalizeConnectionIdentity
} = require("../contract");
const { SamplingSession } = require("../../samplingSession");
const { clampSamplingIntervalMs } = require("../../samplingFrequency");
const {
    NativeDebugSession,
    validateNativeDebug,
    withDebugImages,
    assertDebugElf
} = require("../../services/nativeDebug");
const { createProbeRsAgentFlashHandlers } = require("../../services/nativeFlashService");
const { NATIVE_USB_FAMILIES, nativeProbeSelectionPolicy } = require("../../services/nativeSamplingService");
const { NATIVE_LIMITS } = require("../../services/hardwareBackend");
const { reasonAction } = require("../../services/samplingConfiguration");
const { NativeRttTransport } = require("./rttTransport");
const { writeConnectionIdentity } = require("../../writeAuthorization");
const { elfImages, cubeMxChipModels, matchingProbeRsChips } = require("../../autoDetect");
const { chooseElf } = require("../../hardware/targetDetection");
const { DEFAULT_CONFIGS } = require("../../hardware/probeChoice");
const { normalizeNativeFlashChip } = require("../../hardware/native-flash-options");
const { nativePreflight } = require("../../hardware/flashCommon");
const { prepareProbeRsDeploymentIdentity } = require("./deployment");

const nativeRttHelperRequired = () =>
    Object.assign(backendError("BACKEND_UNSUPPORTED", "Update the probe-rs helper to use RTT"), {
        i18nKey: "backend.rttHelperRequired"
    });

function buildProbeRsNativeInputIdentity(options) {
    const native = options?.native;
    if (!native) return null;
    return {
        backend: "probe-rs",
        elfPath: native.elf,
        elfSha256: native.elfSha256,
        probe: `${native.vendorId.toString(16)}:${native.productId.toString(16)}:${native.serial}`,
        target: native.chip,
        transport: native.protocol
    };
}

async function discoverProbeRsProject(host, vscode, projectRoot = undefined) {
    const projects = await host._cubemxConfiguration.projectChoices();
    const cfg = frontendConfiguration(vscode);
    const hasCustomTarget = Boolean(String(cfg?.get?.("probeRsTargetDescription", "") || "").trim());
    const cwd = host._commandContext?.().cwd;
    const [images, models, inventory] = await Promise.all([
        elfImages(vscode, projectRoot),
        projects.iocPath ? cubeMxChipModels(projects.iocPath).catch(() => []) : [],
        host._connectedProbes?.scan?.().catch(() => ({ devices: [] })) || { devices: [] }
    ]);
    const { elf, rejected } = chooseElf(images, {
        arch: hasCustomTarget ? "" : "arm",
        projectDir: projects.iocPath ? path.dirname(projects.iocPath) : ""
    });
    const model = models.length === 1 && models[0].length <= 128 ? models[0] : "";
    let matches = [];
    let uniqueChip = "";
    let probeRsCatalogError = "";
    if (model && host._nativeSamplingService?.listChips) {
        try {
            const chips = await host._nativeSamplingService.listChips(cwd);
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

async function startProbeRsManagedDebug(
    host,
    { cwd, executable, request, loadFiles, phase, operation, debugLaunch, createServer }
) {
    const lease = debugLaunch.startLease;
    const settings = host._configurationStore.snapshot();
    const elf = path.resolve(cwd, executable);
    const connection = await host._nativeSamplingService.prepareStandalone(cwd, false, elf);
    phase?.("preflight");
    const programming = request === "launch" && loadFiles?.length !== 0;
    let flashOutcomePending = false;
    try {
        const result = await withDebugImages(
            { cwd, elf, elfSha256: connection.native.elfSha256, request, loadFiles },
            async (images) => {
                if (operation && host._backendRouter)
                    host._backendRouter.assertOperationCurrent(
                        operation,
                        request === "attach" ? "attachDebug" : "debug"
                    );
                else host._samplingConfiguration?.assertAvailable("debug");
                if (programming) host._samplingConfiguration?.assertAvailable("flash");
                if (lease.released || !host._nativeSamplingService.isCurrent(connection))
                    throw Object.assign(new Error("The probe configuration changed during debug preparation"), {
                        code: "PROBE_CONFIGURATION_CHANGED"
                    });
                const options = {
                    ...connection,
                    backendId: "probe-rs",
                    cwd,
                    intervalMs: host._sampling.intervalMs,
                    native: { ...connection.native, debug: { launch: request === "launch", images } }
                };
                const handlers = {
                    onSample: (...args) => host._sampling.handleRawSamples(...args),
                    onSampleGap: () => host._sampling.handleSampleGap(),
                    onDegraded: (error) => debugLaunch.reportRuntimeDegraded(server, error),
                    onDisconnect: (error) => {
                        if (debugLaunch.managedServer !== server || server.state === "stopping") return;
                        if (debugLaunch.lifecycle.pending) debugLaunch.reportStartupFailure(error.message);
                        const session = debugLaunch.lifecycle.session || debugLaunch.liveSession();
                        if (session && debugLaunch.matchesManagedSession(session))
                            void Promise.resolve(debugLaunch._vscode.debug.stopDebugging(session)).catch(console.error);
                    }
                };
                const Server = debugLaunch._modules?.NativeDebugSession || NativeDebugSession;
                const server = createServer(options, handlers, { NativeDebugSession: Server });
                debugLaunch.managedServer = server;
                flashOutcomePending = programming;
                const ready = await server.start();
                if (programming && ready.programmed?.reset !== true)
                    throw Object.assign(new Error("Native debug did not acknowledge Flash programming"), {
                        code: "PROBE_RS_PROTOCOL_ERROR"
                    });
                return ready;
            }
        );
        flashOutcomePending = false;
        if (result.programmed?.reset === true) {
            const record = host._firmwareRecord;
            if (record)
                await (
                    loadFiles === undefined
                        ? record.record({
                              elf,
                              sha256: result.elfSha256,
                              connection: {
                                  target: connection.native.chip,
                                  probe: settings.debugger,
                                  probeSerial: connection.native.serial
                              }
                          })
                        : record.forget()
                ).catch(console.error);
        }
        await assertDebugElf(elf, connection.native.elfSha256);
        host._rtt?.onSessionsChanged();
        phase?.("server");
        return result;
    } catch (error) {
        if (
            flashOutcomePending &&
            error.details?.flashPhase !== "preflight" &&
            error.code !== "PROBE_RS_DEBUG_HELPER_OLD"
        ) {
            await host._firmwareRecord?.forget().catch(console.error);
            if (error.code !== "PROBE_RS_FLASH_RESET_FAILED" && error.details?.resultUnknown !== false) {
                error.details = { ...error.details, nativeCode: error.code, resultUnknown: true };
                error.code = "PROBE_RS_FLASH_RESULT_UNKNOWN";
                error.i18nKey = "backend.flashUnknown";
                error.retryable = false;
            }
        }
        if (error.code === "PROBE_RS_FLASH_RESET_FAILED") error.i18nKey = "backend.flashResetFailed";
        if (error.code === "PROBE_RS_DEBUG_ELF_MISMATCH") error.i18nKey = "backend.debugElfMismatch";
        throw error;
    }
}

const KEY_ALIASES = {
    chipInfo: "chip",
    faultRead: "fault",
    flashVerify: "flash",
    flashDeployment: "flash",
    attachDebug: "debug",
    variableWrite: "variables",
    runtimeVariables: "variables"
};

function createProbeRsDiscoveryFacet(host, vscode) {
    return {
        supportedFamilies: NATIVE_USB_FAMILIES,
        probeSelection: nativeProbeSelectionPolicy,
        async listPassiveProbes({ activeBackendId, systemInventory, systemInventoryPromise, cwd }) {
            if (activeBackendId !== "probe-rs") return [];
            const resolvedCwd = cwd || host._commandContext().cwd;
            const inventoryPromise = systemInventoryPromise
                ? systemInventoryPromise.then((res) => res?.inventory ?? res)
                : Promise.resolve(systemInventory || { available: true, devices: [] });
            try {
                const nativeService = host._nativeSamplingService;
                if (!nativeService) {
                    const fallback = await inventoryPromise.catch(() => ({}));
                    return { ...fallback, available: false, devices: [] };
                }
                if (typeof nativeService.listProbesWithSystem === "function") {
                    return await nativeService.listProbesWithSystem(resolvedCwd, inventoryPromise);
                }
                if (typeof nativeService.listProbes !== "function") {
                    const fallback = await inventoryPromise.catch(() => ({}));
                    return { ...fallback, available: false, devices: [] };
                }
                const resolvedInventory = await inventoryPromise;
                return await nativeService.listProbes.call(nativeService, resolvedCwd, resolvedInventory);
            } catch (error) {
                const fallback = await inventoryPromise.catch(() => ({}));
                if (error.code !== "PROBE_RS_NOT_INSTALLED") console.error("probe-rs inventory:", error.message);
                return {
                    ...fallback,
                    available: false,
                    devices: [],
                    ...(error?.code ? { error: { code: error.code, message: error.message } } : {})
                };
            }
        },
        autoDetectWorkspace({ force }) {
            return host._samplingConfiguration.detectWorkspace(!!force);
        },
        discoverProject(projectRoot = undefined) {
            return discoverProbeRsProject(host, vscode, projectRoot);
        },
        async prepareConnection(request = {}) {
            const cwd = request.cwd || host._commandContext().cwd;
            return host._nativeSamplingService.prepareStandalone(
                cwd,
                !!request.forFlash,
                request.debugElf,
                !!request.identify
            );
        },
        async discoverEndpoints() {
            return [];
        },
        async listTargets(request = {}) {
            const cwd = request.cwd || host._commandContext().cwd;
            return host._nativeSamplingService.listChips(cwd);
        }
    };
}

function createProbeRsBackend(host, { vscode }) {
    const hasConfig = typeof vscode?.workspace?.getConfiguration === "function";
    const config = () => (hasConfig ? frontendConfiguration(vscode) : { get: (_k, f) => f });
    const options = async () => {
        const { cwd } = host._commandContext();
        return { isolated: true, cwd, ...(await host._nativeSamplingService.prepareStandalone(cwd)) };
    };
    const makeSession = (prepared, handlers, SessionCtor = SamplingSession) =>
        new SessionCtor({ ...prepared, backendId: "probe-rs", workerFactoryId: "probe-rs" }, handlers);
    return {
        id: "probe-rs",
        displayName: "probe-rs",
        agentTarget(settings) {
            const targetDescription = settings.probeRsTargetDescription || "";
            return {
                target: normalizeNativeFlashChip(settings.probeRsChip, Boolean(targetDescription)),
                targetDescription
            };
        },
        autoDetectDescriptionKey: "sb.autoDetectProbeRsDesc",
        activationMode: "workspace-selected",
        usesOpenOcdEnvironment: false,
        usesLegacyHealthChannel: false,
        priority: 90,
        transportKinds: ["usb"],
        settingKeys: [
            "probeRsChip",
            "probeRsTargetDescription",
            "probeRsNativePath",
            "transport",
            "adapterSpeedKhz",
            "samplingAdapterSpeedKhz"
        ],
        resolveCapabilities(context = {}) {
            const cfg = config();
            const sc = context?.samplingConfiguration || host._samplingConfiguration;
            const reasons = typeof sc?.nativeReasons === "function" ? sc.nativeReasons(cfg) : NATIVE_LIMITS;
            return Object.fromEntries(
                HARDWARE_FEATURES.map((feature) => {
                    const reason =
                        reasons[KEY_ALIASES[feature] || feature] ||
                        (feature === "multicoreDebug" ? "backend.debugSingleCore" : null);
                    const action =
                        reasonAction[reason] ||
                        (reason && !["flash", "flashVerify", "flashDeployment"].includes(feature)
                            ? "switchToOpenOcd"
                            : null);
                    return [
                        feature,
                        {
                            state: reasonAction[reason]
                                ? "blocked"
                                : reason || feature === "targetScan"
                                  ? "unsupported"
                                  : "available",
                            reason,
                            action
                        }
                    ];
                })
            );
        },
        configFields() {
            return [
                {
                    id: "probeRsChip",
                    labelKey: "native.chip",
                    value: config().get("probeRsChip", ""),
                    required: true,
                    selectCommand: "mcu-vscode.selectProbeRsChip",
                    onSelect: () => host._samplingConfiguration?.selectChip?.()
                }
            ];
        },
        checkHealth() {
            const issue = host._nativeSamplingService?.helperIssue?.(config());
            if (!issue) {
                return { state: "ready", titleKey: "native.backend", key: null, actions: [] };
            }
            return {
                state: issue === "backend.helperUnavailable" ? "missing" : "error",
                titleKey: "native.backend",
                key: issue,
                actions: [
                    { id: "configureHelper", labelKey: "sb.selectPath", primary: true },
                    { id: "switchToOpenOcd", labelKey: "backend.switchToOpenOcd", primary: false }
                ]
            };
        },
        async handleHealthAction(action) {
            if (action === "switchToOpenOcd") {
                return host._samplingConfiguration?.selectBackend?.("openocd");
            }
            if (action === "configureHelper" || action === "installHelper") {
                await vscode.commands?.executeCommand?.(
                    "workbench.action.openSettings",
                    "emberprobe.probeRsNativePath"
                );
                return true;
            }
            if (action === "recheck") {
                return this.checkHealth();
            }
            return null;
        },
        requiresDapStopEpoch: true,
        writeConnectionIdentity(options) {
            return writeConnectionIdentity(options);
        },
        connectionIdentity(connection) {
            const native = connection?.native || {};
            const vid = Number.isInteger(native.vendorId) ? native.vendorId.toString(16).padStart(4, "0") : "";
            const pid = Number.isInteger(native.productId) ? native.productId.toString(16).padStart(4, "0") : "";
            const serial = native.serial || native.probe?.serial || connection?.probeSerial || undefined;
            const probe =
                vid && pid && serial
                    ? `${vid}:${pid}:${serial}`
                    : connection?.probe || (serial ? `usb:${serial}` : undefined);
            return normalizeConnectionIdentity({
                backendId: "probe-rs",
                transportKind: "usb",
                probe,
                probeSerial: serial,
                deviceId: connection?.deviceId || connection?.nativeSelection?.deviceId,
                target: native.chip || connection?.chip || connection?.target,
                sessionId: connection?.nativeConnectionId,
                anonymous: false,
                ...(connection?.nativeIdentity ? { settingsFingerprint: connection.nativeIdentity } : {})
            });
        },
        assertSessionCurrent(session) {
            if (!session) throw backendError("PROBE_SESSION_MISSING", "No active write session");
            if (
                host._probeConnectionService?.isStale?.(session) ||
                (host._nativeSamplingService && !host._nativeSamplingService.isCurrent(session.options))
            ) {
                host._probeConnectionService?.markStale?.(session);
                throw backendError(
                    "PROBE_SESSION_STALE",
                    "Connection settings changed; stop and restart the session before writing"
                );
            }
        },
        isConnectionCurrent(session) {
            if (!session) return false;
            if (host._probeConnectionService?.isStale?.(session)) return false;
            return host._nativeSamplingService.isCurrent(session.options);
        },
        facets: {
            discovery: createProbeRsDiscoveryFacet(host, vscode),
            sampling: {
                workerFactoryId: "probe-rs",
                requiresActiveSessionForWrite: true,
                activeWriteMissingKey: "backend.nativeWriteNeedsSampling",
                writeUnavailableKey: "backend.nativeWriteUnavailable",
                limits: () => DEFAULT_SAMPLING_LIMITS,
                augmentStatus(status, _stats, session) {
                    if (status.source !== "dap") {
                        status.source = "probe-rs";
                        status.guardedWrite = session?.capabilities?.guardedWrite === true;
                        status.noWriteHaltRisk = true;
                        status.requiresAlignedWordWrite = true;
                    }
                },
                async prepareOptions(context) {
                    const prepared = await options();
                    context.assertActive?.();
                    return {
                        ...prepared,
                        intervalMs: clampSamplingIntervalMs(
                            context.intervalMs,
                            context.fallbackIntervalMs,
                            DEFAULT_SAMPLING_LIMITS.minIntervalMs,
                            DEFAULT_SAMPLING_LIMITS.maxIntervalMs
                        ),
                        adaptiveAdapterSpeed: context.adaptiveAdapterSpeed ?? "sampling"
                    };
                },
                createSession: makeSession
            },
            flash: {
                ...createProbeRsAgentFlashHandlers(),
                planAgentFlash(planOptions, { configured }) {
                    return nativePreflight(planOptions.workspace, configured, planOptions);
                },
                supportsExternalDeployment: false,
                prepareDeploymentIdentity: (plan) =>
                    prepareProbeRsDeploymentIdentity(host._nativeSamplingService, plan),
                assertDownloadReady() {
                    host._nativeSamplingService.requireSelectedProbe();
                },
                prepareDownload({ elfPath, cwd, assertActive, deployment = undefined }) {
                    if (!elfPath && !deployment) return { warnKey: "msg.configIncomplete" };
                    return {
                        options: {
                            backend: "probe-rs",
                            elf: elfPath,
                            cwd,
                            ...(deployment ? { deployment } : {}),
                            onDownloaded: (image) =>
                                deployment
                                    ? host._firmwareRecord.recordDeployment({
                                          plan: deployment.plan,
                                          connection: image.connection
                                      })
                                    : host._firmwareRecord.record(image),
                            assertActive
                        },
                        onComplete: async () => {
                            await deployment?.onSuccess?.();
                        }
                    };
                },
                download(request, onProgress) {
                    return typeof host._flashService.downloadNative === "function"
                        ? host._flashService.downloadNative(vscode, { ...request, backend: "probe-rs" }, onProgress)
                        : host._flashService.download(vscode, { ...request, backend: "probe-rs" }, onProgress);
                }
            },
            debug: {
                mode: "gdb-server",
                usesOpenOcd: false,
                capabilities: {
                    multicore: false,
                    rtos: false,
                    dataBreakpoints: false,
                    supportsRestart: true,
                    preProgrammedByServer: true,
                    requiresFlashConfirmationBeforeLaunch: true,
                    runtimeRead: true,
                    supportsMonitorCommands: false,
                    degradedI18nKey: "live.nativeSamplingDegraded"
                },
                validateImages(images, serverOptions, rtos, request) {
                    validateNativeDebug(images, serverOptions, rtos, request);
                    if (request === "launch" && images.loadFiles?.length !== 0)
                        host._samplingConfiguration?.assertAvailable("flash");
                },
                createServer(prepared, handlers, overrides = {}) {
                    const Server = overrides.NativeDebugSession || NativeDebugSession;
                    return new Server({ ...prepared, backendId: "probe-rs" }, handlers);
                },
                decorateLaunchConfig(debugConfig, _serverOptions, _target, managed) {
                    debugConfig.__emberprobeNativeDebug = true;
                    debugConfig.__emberprobeCapabilities = {
                        dataBreakpoints: false,
                        rtos: false,
                        supportsRestart: true,
                        preProgrammedByServer: true
                    };
                    if (managed?.elfSha256) debugConfig.__emberprobeNativeElfSha256 = managed.elfSha256;
                    return debugConfig;
                },
                startManagedDebug(params) {
                    return startProbeRsManagedDebug(host, {
                        ...params,
                        createServer: (prepared, handlers, overrides) =>
                            this.createServer(prepared, handlers, overrides)
                    });
                }
            },
            rtt: {
                transportKind: "native-stream",
                usesNativeChipSession: true,
                createTransport: ({ clock }) => new NativeRttTransport(clock),
                nativeInputIdentity: buildProbeRsNativeInputIdentity,
                inputIdentity(options) {
                    const native = buildProbeRsNativeInputIdentity(options);
                    return native ? { ...native, anonymous: false } : null;
                },
                validateOwnSession(session) {
                    if (session?.capabilities?.rtt !== true) throw nativeRttHelperRequired();
                },
                incompatibleSamplingError: nativeRttHelperRequired,
                async prepareOwnSessionOptions() {
                    return { ...(await options()), adaptiveAdapterSpeed: false, intervalMs: 10000 };
                },
                createOwnSession: makeSession
            },
            chipInfo: {
                usesNativeReadFlow: true,
                displayMetadata: Object.freeze({
                    omitTargetState: true,
                    targetLabelKey: "chip.configuredModel",
                    titleFallbackField: "deviceId",
                    targetControl: false
                }),
                /** @param {{ cwd?: string, session?: any }} [req] */
                read(req = {}) {
                    const { cwd, session } = req;
                    return session ? session.readChip() : host._nativeSamplingService.readChip(cwd);
                }
            }
        }
    };
}

module.exports = { createProbeRsBackend };
