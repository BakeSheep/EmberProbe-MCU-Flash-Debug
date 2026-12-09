"use strict";

const {
    HARDWARE_FEATURES,
    DEFAULT_SAMPLING_LIMITS,
    normalizeConnectionIdentity,
    normalizeEndpoint
} = require("../contract");
const { OpenOcdRttTransport } = require("./rttTransport");
const { CACHE_KEYS } = require("../../cacheKeys");
const { writeConnectionIdentity } = require("../../writeAuthorization");
const { flashSpeedKhz, requiresFlashBounds } = require("../../hardware/openocdFlash");
const { isTcpBackend } = require("../../hardware/probeSpeedPolicy");
const { clampSamplingIntervalMs } = require("../../samplingFrequency");
const openocdScripts = require("../../openocdScripts");

const OPENOCD_SETTING_KEYS = Object.freeze([
    "openocdPath",
    "transport",
    "adapterSpeedKhz",
    "cmsisDapQuirk",
    "samplingAdapterSpeedKhz",
    "tclPort"
]);

/**
 * Wraps the existing OpenOCD runtime, flash, debug server, RTT, chip info, and fault implementations
 * behind the unified hardware backend SPI without changing any runtime behavior.
 * @param {any} host
 * @param {{ vscode: any, ManagedOpenOcdSession?: any, OpenOcdDebugController?: any, allocateDebugPorts?: Function }} modules
 */
function createOpenOcdBackend(host, modules) {
    const { vscode } = modules;

    function currentConfig() {
        return vscode.workspace.getConfiguration("emberprobe");
    }

    function sessionCtor(override) {
        return override || modules.ManagedOpenOcdSession || require("../../liveWatch").ManagedOpenOcdSession;
    }

    function debugControllerCtor(override) {
        return (
            override ||
            modules.OpenOcdDebugController ||
            require("../../services/debugServerController").OpenOcdDebugController
        );
    }

    function portAllocator(override) {
        return (
            override || modules.allocateDebugPorts || require("../../services/debugServerController").allocateDebugPorts
        );
    }

    return {
        id: "openocd",
        displayName: "OpenOCD",
        activationMode: "workspace-selected",
        priority: 100,
        transportKinds: ["usb", "tcp"],
        settingKeys: OPENOCD_SETTING_KEYS,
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
                    labelKey: "sb.debugger",
                    value: state?.get(CACHE_KEYS.debugger) || "",
                    required: true,
                    selectCommand: "mcu-vscode.selectDebugger"
                },
                {
                    id: "mcu",
                    labelKey: "sb.mcuCore",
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

        isConnectionCurrent(session) {
            if (!session) return false;
            return !host._probeConnectionService?.settingsChanged?.(session);
        },

        facets: {
            discovery: {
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
                }
            },

            sampling: {
                workerFactoryId: "openocd",
                limits() {
                    return DEFAULT_SAMPLING_LIMITS;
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
                        intervalMs: clampSamplingIntervalMs(ctx.intervalMs, ctx.fallbackIntervalMs ?? 100)
                    };
                },
                createSession(options, handlers, SessionCtor) {
                    const Ctor = sessionCtor(SessionCtor);
                    return new Ctor({ backendId: "openocd", ...options }, handlers);
                }
            },

            flash: {
                async download(options, onProgress) {
                    return host._flashService.download(vscode, options, onProgress);
                }
            },

            debug: {
                mode: "gdb-server",
                capabilities: Object.freeze({
                    multicore: true,
                    rtos: true,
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
                createServer(options, handlers, overrides = {}) {
                    const Controller = debugControllerCtor(overrides.OpenOcdDebugController);
                    return new Controller({ backendId: "openocd", ...options }, handlers);
                },
                allocatePorts(count, excluded, allocatorOverride) {
                    return portAllocator(allocatorOverride)(count, excluded);
                },
                decorateLaunchConfig(debugConfig, serverOptions, target) {
                    if (debugConfig.request === "launch" && serverOptions) {
                        debugConfig.__emberprobeDownloadSpeedKhz = flashSpeedKhz(serverOptions);
                        if (Number(serverOptions.adapterSpeedKhz) > 0)
                            debugConfig.__emberprobeExplicitDownloadSpeed = true;
                        if (isTcpBackend(serverOptions)) debugConfig.__emberprobeBackendKind = "tcp";
                        if (requiresFlashBounds(target)) debugConfig.__emberprobeFlashBounds = true;
                    }
                    return debugConfig;
                }
            },

            rtt: {
                transportKind: "tcp",
                createTransport(options) {
                    return new OpenOcdRttTransport(options);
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
                    return new Ctor({ backendId: "openocd", ...options }, handlers);
                }
            },

            chipInfo: {
                read(options, onEvent) {
                    return host._chipInfoService.chipInfo.readChipInfo(vscode, options, onEvent);
                },
                control(options, action) {
                    return host._chipInfoService.chipInfo.controlTarget(options, action);
                }
            },

            fault: {
                read(options, functionsProvider) {
                    return host._faultService.read(options, functionsProvider);
                }
            },

            driver: {
                isSupported() {
                    return process.platform === "win32";
                },
                service() {
                    return host._probeDriverService;
                }
            }
        }
    };
}

module.exports = { createOpenOcdBackend, OPENOCD_SETTING_KEYS };
