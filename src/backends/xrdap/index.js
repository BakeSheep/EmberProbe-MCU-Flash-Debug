"use strict";
const { frontendConfiguration } = require("../../services/frontendSettings");

const { HARDWARE_FEATURES, backendError, normalizeConnectionIdentity, normalizeEndpoint } = require("../contract");
const { SamplingSession } = require("../../samplingSession");
const { XrDapSamplingSession } = require("../../xrdapSession");
const { withXrDapTarget } = require("../../services/xrdapTargetSession");
const { XrDapRttTransport } = require("./rttTransport");
const { getXrDapNative } = require("../../xrdapNative");
const { writeConnectionIdentity } = require("../../writeAuthorization");
const { reportTargetIdentity, reportTargetMismatch } = require("../../chip/targetIdentity");
const { trustedSerial } = require("../../hardware/probeConnection");
const { isXrDapProbeCandidate } = require("../../xrdapPlan");
const {
    XRDAP_SAMPLING_LIMITS,
    applyXrDapStatusFields,
    xrdapChartTelemetry,
    xrdapFallbackStatus,
    canFallbackXrDap,
    canKeepXrDapSession,
    canUpgradeToXrDapSession,
    hasConnectedXrDapProbe,
    nativeOnlyXrDapSpec,
    prepareXrDapConnection,
    selectXrDapSessionConfig,
    validateXrDapSpec,
    xrDapSessionConfig
} = require("../../xrdapControllerHelper");

const XRDAP_SETTING_KEYS = Object.freeze(["xrdap.spec"]);
const SUPPORTED_XRDAP_FEATURES = new Set([
    "sampling",
    "variables",
    "variableWrite",
    "runtimeVariables",
    "peripherals",
    "rtt"
]);

function configuredSpec(cfg) {
    return String(cfg?.get?.("xrdap.spec", "") || "").trim();
}

function explicitEndpointDescriptor(spec) {
    if (!spec || /^usb(?::|$)/i.test(spec)) return null;
    try {
        if (/^tcp:/i.test(spec)) {
            return normalizeEndpoint({
                transportKind: "tcp",
                endpoint: spec,
                discoverySource: "manual",
                label: `XR-DAP (${spec})`
            });
        }
        if (/^serial:/i.test(spec) || /^COM\d+$/i.test(spec) || /^\/dev\/\S+$/.test(spec)) {
            return normalizeEndpoint({
                transportKind: "serial",
                endpoint: spec,
                discoverySource: "serial",
                label: `XR-DAP (${spec})`
            });
        }
    } catch {
        return null;
    }
    return null;
}

function createXrDapSamplingFacet(host, config, getRouter, isAvailable, modules) {
    return {
        workerFactoryId: "xrdap",
        recoveringKey: "live.xrdapReadRecovering",
        startBeforeDefer: true,
        limits: () => XRDAP_SAMPLING_LIMITS,
        isOverlayWriteIdentity(identity) {
            return Boolean(identity && typeof identity === "object" && "memoryAp" in identity);
        },
        async adoptTemporaryWriteConnection(preparedOptions) {
            const cfg = config();
            const connection = await prepareXrDapConnection(
                preparedOptions,
                cfg,
                host._probeConnectionService?.runOpenOcd
            );
            return xrDapSessionConfig(connection, cfg) || connection;
        },
        async tryAdoptTemporary(preparedOptions, ctx = {}) {
            const cfg = config();
            const connection = await prepareXrDapConnection(
                preparedOptions,
                cfg,
                host._probeConnectionService?.runOpenOcd
            );
            ctx.assertActive?.();
            const xr = xrDapSessionConfig(connection, cfg);
            if (!xr) {
                if (nativeOnlyXrDapSpec(connection, cfg)) {
                    throw backendError(
                        "XRDAP_OPENOCD_UNAVAILABLE",
                        "The XR-DAP endpoint requires a matching OpenOCD interface"
                    );
                }
                return null;
            }
            return {
                options: {
                    ...xr,
                    backendId: "xrdap",
                    backend: "xrdap",
                    temporaryXrDap: true,
                    clock: ctx.clock
                },
                fallbackConnection: connection,
                isFallbackError: (err) => canFallbackXrDap(xr, err)
            };
        },
        retainForWriteConfirmation: (session) => session.options?.selectionIdentity?.kind === "serial",
        writeRuntimeContext(session) {
            const temporary = session.options?.temporaryXrDap === true;
            return {
                sessionId:
                    temporary && !session.options.selectionIdentity?.anonymous ? null : session.options?.xrdapSessionId,
                ...(temporary ? { targetIdentity: session.identity } : {})
            };
        },
        createTemporarySession(options, handlers, overrides = {}) {
            const Ctor = overrides?.SessionCtor || modules.XrDapSamplingSession || XrDapSamplingSession;
            return new Ctor(options, { ...handlers, onTargetIdentity: reportTargetIdentity });
        },
        validateTemporarySession(session, { requireWrite = false } = {}) {
            if (requireWrite && !session?.canWrite) {
                throw Object.assign(new Error("The XR-DAP probe does not support writes"), {
                    code: "XRDAP_UNSUPPORTED_FIRMWARE"
                });
            }
            if (requireWrite && !/[1-9A-E]/i.test(session?.identity?.cpuid || "")) {
                throw Object.assign(new Error("Cannot verify the XR-DAP target before writing"), {
                    code: "PROBE_IDENTITY_UNVERIFIED"
                });
            }
        },
        onTemporaryStartError(error) {
            reportTargetMismatch(error);
        },
        isAvailable,
        canHandle(context = {}, primary) {
            if (primary?.id !== "openocd" || host._debugBridge?.hasSession) return false;
            if (host._rtt?.requiresSharedOpenOcdSampling?.()) return false;
            const activeItems = Array.isArray(context.activeItems) ? context.activeItems : [];
            if (!activeItems.length) return false;
            if (host._sampling && canUpgradeToXrDapSession(host._sampling, activeItems)) return true;
            return isAvailable({ ...context, primaryBackend: primary });
        },
        canKeepSession(context = {}) {
            return host._sampling ? canKeepXrDapSession(host._sampling, context.activeItems || []) : true;
        },
        canUpgradeFrom(currentId, context = {}) {
            return (
                currentId === "openocd" &&
                !!host._sampling &&
                canUpgradeToXrDapSession(host._sampling, context.activeItems || [])
            );
        },
        isFallbackError(error, preparedOptions = null) {
            if (error?.code === "XRDAP_UNSUPPORTED_PLAN") return true;
            return canFallbackXrDap(preparedOptions || error?.xrdapOptions || {}, error || {});
        },
        extractFallbackContext(error, preparedOptions) {
            const reusedOptions = error?.xrdapConnection || preparedOptions?.fallbackConnection || null;
            const startFailure = error?.code === "XRDAP_UNSUPPORTED_PLAN" ? null : error;
            const reason = error?.fallbackReason || error?.details?.reason || null;
            const extraOptions = {
                xrdapStartFailed: Boolean(startFailure),
                ...(startFailure && reusedOptions?.selectionIdentity?.kind === "usb"
                    ? { adapterSerial: reusedOptions.selectionIdentity.serial }
                    : {})
            };
            return {
                fromBackendId: "xrdap",
                reusedOptions,
                extraOptions,
                fallbackStatus: xrdapFallbackStatus(reason, startFailure)
            };
        },
        async tryAdoptPrepared(preparedOptions, ctx = {}) {
            if (ctx.sharedWithRtt) return null;
            const cfg = config();
            const connection = await prepareXrDapConnection(
                preparedOptions,
                cfg,
                host._probeConnectionService?.runOpenOcd
            );
            ctx.assertActive?.();
            const selection = selectXrDapSessionConfig({
                controller: host._sampling,
                cfg,
                connection,
                activeItems: ctx.activeItems || host._sampling?.activeReadPlan?.() || [],
                intervalMs: ctx.intervalMs ?? host._sampling?.intervalMs
            });
            if (!selection?.config) {
                if (nativeOnlyXrDapSpec(connection, cfg)) {
                    throw backendError(
                        "XRDAP_OPENOCD_UNAVAILABLE",
                        "The XR-DAP endpoint requires a matching OpenOCD interface",
                        { details: selection?.reason ? { reason: selection.reason } : undefined }
                    );
                }
                return selection?.reason
                    ? { options: null, fallbackStatus: xrdapFallbackStatus(selection.reason, null) }
                    : null;
            }
            return {
                options: {
                    ...selection.config,
                    backendId: "xrdap",
                    backend: "xrdap",
                    fallbackConnection: connection
                }
            };
        },
        augmentStatus(status, stats, session, fallbackIntervalMs) {
            applyXrDapStatusFields(status, stats, session, fallbackIntervalMs);
            if (status.source !== "dap") status.noWriteHaltRisk = true;
        },
        augmentPrimaryStatus(status) {
            if (host._sampling && hasConnectedXrDapProbe(host._sampling)) status.xrdapAvailable = true;
        },
        chartTelemetry(status) {
            return xrdapChartTelemetry(status);
        },
        startupNotices(session) {
            const notices = [];
            const clockFallback = session?.stats?.()?.xrdapClockFallback;
            if (clockFallback) {
                notices.push({
                    key: "live.xrdapClockFallback",
                    params: clockFallback,
                    severity: "warning"
                });
            }
            return notices;
        },
        async shareWithRtt(controller) {
            if (controller.session?.options?.nativeOnly) {
                throw Object.assign(new Error("RTT requires an OpenOCD interface bound to the XR-DAP endpoint"), {
                    code: "RTT_XRDAP_UNSUPPORTED"
                });
            }
            await controller.stop({ preserveIntent: true });
            if (controller.intent) await controller.start(undefined, controller.intervalMs, "rtt");
        },
        async prepareOptions(ctx = {}) {
            const openocd = (ctx.router || getRouter())?.getBackend?.("openocd");
            if (!openocd?.facets?.sampling?.prepareOptions) {
                throw backendError("BACKEND_NOT_FOUND", "OpenOCD backend is required to prepare XR-DAP");
            }
            const prepared = await openocd.facets.sampling.prepareOptions({
                ...ctx,
                deferTclPort: true
            });
            const cfg = config();
            const connection = await prepareXrDapConnection(prepared, cfg, host._probeConnectionService?.runOpenOcd);
            ctx.assertActive?.();
            const selection = selectXrDapSessionConfig({
                controller: host._sampling,
                cfg,
                connection,
                activeItems: ctx.activeItems || host._sampling?.activeReadPlan?.() || [],
                intervalMs: ctx.intervalMs ?? host._sampling?.intervalMs
            });
            if (!selection?.config) {
                if (nativeOnlyXrDapSpec(connection, cfg)) {
                    throw backendError(
                        "XRDAP_OPENOCD_UNAVAILABLE",
                        "The XR-DAP endpoint requires a matching OpenOCD interface",
                        { details: selection?.reason ? { reason: selection.reason } : undefined }
                    );
                }
                throw backendError("XRDAP_UNSUPPORTED_PLAN", "XR-DAP rejected the sampling plan", {
                    details: selection?.reason ? { reason: selection.reason } : undefined,
                    xrdapConnection: connection,
                    fallbackReason: selection?.reason || null
                });
            }
            return {
                ...selection.config,
                backendId: "xrdap",
                backend: "xrdap",
                fallbackConnection: connection
            };
        },
        createSession(options, handlers, SessionCtor) {
            const Ctor = SessionCtor || modules.ManagedOpenOcdSession || SamplingSession;
            return new Ctor(
                {
                    ...options,
                    backendId: "xrdap",
                    workerFactoryId: "xrdap",
                    backend: "xrdap",
                    backendDisplayName: "XR-DAP"
                },
                handlers
            );
        }
    };
}

function createXrDapRttFacet(host, config, modules) {
    return {
        transportKind: "native-stream",
        requiresWritableAndExactBlock: true,
        usesTargetEpochControl: true,
        canHandle(context = {}, primary) {
            if (primary?.id !== "openocd") return false;
            return context?.session?.options?.backend === "xrdap" || context?.session?.options?.backendId === "xrdap";
        },
        inputIdentity(options) {
            const selection = options?.selectionIdentity || {};
            const probeSerial = selection.serial || options?.probeSerial || "";
            const endpoint = selection.endpoint || options?.endpoint || "";
            const anonymous = selection.anonymous === true || options?.anonymous === true;
            return {
                backend: "xrdap",
                ...(options?.probe ? { probe: String(options.probe) } : {}),
                ...(probeSerial ? { probeSerial: String(probeSerial) } : {}),
                ...(endpoint ? { endpoint: String(endpoint) } : {}),
                ...(options?.target ? { target: String(options.target) } : {}),
                anonymous
            };
        },
        validateOwnSession(session) {
            if (!session?.canWrite) {
                throw Object.assign(new Error("XR-DAP RTT needs a writable probe"), {
                    code: "XRDAP_UNSUPPORTED_FIRMWARE"
                });
            }
        },
        createTransport({ clock, control, enqueue }) {
            return new XrDapRttTransport(clock, control, enqueue);
        },
        createOwnSession(options, handlers, SessionCtor) {
            const Ctor = SessionCtor || modules.ManagedOpenOcdSession || SamplingSession;
            return new Ctor(
                {
                    ...options,
                    backendId: "xrdap",
                    workerFactoryId: "xrdap",
                    backend: "xrdap",
                    backendDisplayName: "XR-DAP"
                },
                handlers
            );
        },
        async tryAdoptPreparedOwnSession(options, { exactBlock }) {
            const cfg = config();
            const prepared = exactBlock
                ? await prepareXrDapConnection(options, cfg, host._probeConnectionService?.runOpenOcd)
                : options;
            const xr = exactBlock && xrDapSessionConfig(prepared, cfg);
            if (xr)
                return {
                    options: { ...xr, backendId: "xrdap" },
                    isFallbackError: (err) => canFallbackXrDap(xr, err)
                };
            if (nativeOnlyXrDapSpec(prepared, cfg)) {
                throw Object.assign(new Error("The XR-DAP endpoint requires an exact RTT control block"), {
                    code: "RTT_XRDAP_UNSUPPORTED"
                });
            }
            return null;
        }
    };
}

/**
 * Registers XR-DAP as an auto-overlay sampling and RTT backend over OpenOCD workspaces.
 * @param {any} host
 * @param {{ vscode?: any, ManagedOpenOcdSession?: any, getRouter?: () => any, isNativeAvailable?: () => boolean }} modules
 */
function createXrDapBackend(host, modules = {}) {
    const { vscode } = modules;
    const config = () => frontendConfiguration(vscode) || { get: (_k, f) => f };
    const getRouter = () => host._backendRouter || modules.getRouter?.() || null;

    function isAvailable(context = {}) {
        const primaryId = context.primaryBackend?.id || getRouter()?.activeBackend?.()?.id || "openocd";
        if (primaryId !== "openocd" || host._debugBridge?.hasSession) return false;
        const controller = host._sampling;
        if (controller?.session?.options?.backend === "xrdap") return true;
        if (controller && hasConnectedXrDapProbe(controller)) return true;
        return !!(configuredSpec(config()) && getXrDapNative().available);
    }

    return {
        id: "xrdap",
        displayName: "XR-DAP",
        descriptionKey: "backend.specificProbesOnly",
        activationMode: "auto-overlay",
        overlayTargets: ["openocd"],
        showInBackendPicker: true,
        probeSpecific: true,
        priority: 120,
        pickerPriority: 94,
        transportKinds: ["usb", "tcp", "serial"],
        settingKeys: XRDAP_SETTING_KEYS,
        normalizeSetting(key, value) {
            return key === "xrdap.spec" && typeof value === "string" ? value.trim() : value;
        },
        validateSettings(settings) {
            if (settings["xrdap.spec"] !== undefined) validateXrDapSpec(settings["xrdap.spec"]);
        },
        exclusivity: {
            holdsPhysicalProbe: true,
            persistentHold: false,
            incompatibleWithActive: ["debug"]
        },

        resolveCapabilities(context = {}) {
            const sessionIsXrDap =
                context?.session?.options?.backend === "xrdap" || context?.session?.options?.backendId === "xrdap";
            const available = sessionIsXrDap || getXrDapNative().available;
            return Object.fromEntries(
                HARDWARE_FEATURES.map((feature) => {
                    if (!SUPPORTED_XRDAP_FEATURES.has(feature)) {
                        return [
                            feature,
                            {
                                state: "unsupported",
                                backend: "xrdap",
                                providerId: "xrdap",
                                reason: null,
                                action: null
                            }
                        ];
                    }
                    return [
                        feature,
                        {
                            state: available ? "available" : "unsupported",
                            backend: "xrdap",
                            providerId: "xrdap",
                            reason: null,
                            action: null
                        }
                    ];
                })
            );
        },

        writeConnectionIdentity(options, session) {
            return writeConnectionIdentity(
                options?.temporaryXrDap ? { ...options, targetIdentity: session?.identity } : options
            );
        },

        connectionIdentity(connection) {
            const selection = connection?.selectionIdentity || {};
            const transportKind = selection.kind === "tcp" ? "tcp" : selection.kind === "serial" ? "serial" : "usb";
            const endpoint = selection.endpoint || connection?.spec || undefined;
            const probeSerial = selection.serial || connection?.probeSerial || undefined;
            return normalizeConnectionIdentity({
                backendId: "xrdap",
                transportKind,
                endpoint,
                probe: connection?.probe,
                probeSerial,
                deviceId: connection?.deviceId || selection.deviceId,
                target: connection?.target,
                sessionId: connection?.xrdapSessionId || selection.sessionId,
                anonymous: selection.anonymous === true
            });
        },

        assertSessionCurrent(session) {
            if (!session) throw backendError("PROBE_SESSION_MISSING", "No active write session");
            if (
                session.options?.configuredXrDapSpec !== undefined &&
                session.options.configuredXrDapSpec !== configuredSpec(config())
            ) {
                host._probeConnectionService?.markStale?.(session);
                throw backendError(
                    "PROBE_SESSION_STALE",
                    "Connection settings changed; stop and restart the session before writing"
                );
            }
            host._probeConnectionService?.assertCurrent?.(session);
        },

        isConnectionCurrent(session) {
            if (!session) return false;
            if (host._probeConnectionService?.isStale?.(session)) return false;
            if (
                session.options?.configuredXrDapSpec !== undefined &&
                session.options.configuredXrDapSpec !== configuredSpec(config())
            )
                return false;
            return !host._probeConnectionService?.settingsChanged?.(session);
        },

        facets: {
            discovery: {
                async discoverEndpoints() {
                    const descriptor = explicitEndpointDescriptor(configuredSpec(config()));
                    return descriptor ? [descriptor] : [];
                },
                async detectConnectedHardware(context = {}) {
                    if (host._sampling?.session?.options?.backend === "xrdap") return true;
                    const isNativeAvailable = modules.isNativeAvailable || (() => getXrDapNative().available);
                    if (!isNativeAvailable()) return false;
                    const spec = configuredSpec(config());
                    const inventory =
                        context.systemInventory ||
                        (typeof context.getSystemInventory === "function"
                            ? await context.getSystemInventory()
                            : null) ||
                        host._connectedProbes?.inventory?.()?.latest?.inventory ||
                        null;
                    const devices = Array.isArray(inventory?.devices) ? inventory.devices : [];
                    if (spec) {
                        if (/^usb:/i.test(spec)) {
                            const serial = spec.slice(4);
                            if (!inventory?.available) return false;
                            return devices.some(
                                (device) =>
                                    trustedSerial(device, "cmsis-dap") === serial ||
                                    String(device?.serial || "") === serial
                            );
                        }
                        if (/^(?:tcp:|serial:)\S|^COM\d+$|^\/dev\/\S/i.test(spec)) return true;
                    }
                    const resolvedId = host._resolvedProbeConnection?.selectionIdentity;
                    if (
                        resolvedId?.kind === "tcp" &&
                        resolvedId.endpoint &&
                        isXrDapProbeCandidate({ host: resolvedId.endpoint })
                    ) {
                        return true;
                    }
                    return devices.some((device) =>
                        isXrDapProbeCandidate({
                            ...device,
                            serial: trustedSerial(device, "cmsis-dap") || device?.serial,
                            name: [device?.product, device?.name].filter(Boolean).join(" ")
                        })
                    );
                }
            },
            sampling: createXrDapSamplingFacet(host, config, getRouter, isAvailable, modules),
            rtt: createXrDapRttFacet(host, config, modules),
            chipInfo: {
                canHandle: () => false,
                tryWithPreparedTarget(
                    preparedOptions,
                    { task, fallback, requireWrite = false, assertLease = () => {} }
                ) {
                    return withXrDapTarget(preparedOptions, config(), host._probeConnectionService, task, fallback, {
                        requireWrite,
                        assertLease
                    });
                }
            },
            fault: {
                canHandle: () => false,
                tryWithPreparedTarget(
                    preparedOptions,
                    { task, fallback, requireWrite = false, assertLease = () => {} }
                ) {
                    return withXrDapTarget(preparedOptions, config(), host._probeConnectionService, task, fallback, {
                        requireWrite,
                        assertLease
                    });
                }
            }
        }
    };
}

module.exports = { createXrDapBackend, XRDAP_SETTING_KEYS };
