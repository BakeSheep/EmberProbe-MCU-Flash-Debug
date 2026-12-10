"use strict";

const { HARDWARE_FEATURES, backendError, normalizeConnectionIdentity, normalizeEndpoint } = require("../contract");
const { SamplingSession } = require("../../samplingSession");
const { XrDapRttTransport } = require("./rttTransport");
const { getXrDapNative } = require("../../xrdapNative");
const {
    XRDAP_SAMPLING_LIMITS,
    canFallbackXrDap,
    canKeepXrDapSession,
    canUpgradeToXrDapSession,
    hasConnectedXrDapProbe,
    nativeOnlyXrDapSpec,
    prepareXrDapConnection,
    selectXrDapSessionConfig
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

/**
 * Registers XR-DAP as an auto-overlay sampling and RTT backend over OpenOCD workspaces.
 * @param {any} host
 * @param {{ vscode: any, ManagedOpenOcdSession?: any }} modules
 */
function createXrDapBackend(host, modules) {
    const { vscode } = modules;
    const config = () => vscode.workspace.getConfiguration("emberprobe");

    function isAvailable(context = {}) {
        const primaryId = context.primaryBackend?.id || host._backendRouter?.activeBackend?.()?.id || "openocd";
        if (primaryId !== "openocd" || host._debugBridge?.hasSession) return false;
        const controller = host._sampling;
        if (controller?.session?.options?.backend === "xrdap") return true;
        if (controller && hasConnectedXrDapProbe(controller)) return true;
        return !!(configuredSpec(config()) && getXrDapNative().available);
    }

    return {
        id: "xrdap",
        displayName: "XR-DAP",
        activationMode: "auto-overlay",
        priority: 120,
        transportKinds: ["usb", "tcp", "serial"],
        settingKeys: XRDAP_SETTING_KEYS,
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

        isConnectionCurrent(session) {
            if (!session) return false;
            return !host._probeConnectionService?.settingsChanged?.(session);
        },

        facets: {
            discovery: {
                async discoverEndpoints() {
                    const descriptor = explicitEndpointDescriptor(configuredSpec(config()));
                    return descriptor ? [descriptor] : [];
                }
            },

            sampling: {
                workerFactoryId: "xrdap",
                limits: () => XRDAP_SAMPLING_LIMITS,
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
                isFallbackError(error) {
                    if (error?.code === "XRDAP_UNSUPPORTED_PLAN") return true;
                    return canFallbackXrDap(error?.xrdapOptions || {}, error || {});
                },
                async prepareOptions(ctx = {}) {
                    const openocd = host._backendRouter?.getBackend?.("openocd");
                    if (!openocd?.facets?.sampling?.prepareOptions) {
                        throw backendError("BACKEND_NOT_FOUND", "OpenOCD backend is required to prepare XR-DAP");
                    }
                    const cfg = config();
                    const prepared = await openocd.facets.sampling.prepareOptions({
                        ...ctx,
                        deferTclPort: true
                    });
                    const connection = await prepareXrDapConnection(
                        prepared,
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
                        throw backendError("XRDAP_UNSUPPORTED_PLAN", "XR-DAP rejected the sampling plan", {
                            details: selection?.reason ? { reason: selection.reason } : undefined,
                            xrdapConnection: connection,
                            fallbackReason: selection?.reason || null
                        });
                    }
                    return { ...selection.config, backendId: "xrdap", backend: "xrdap" };
                },
                createSession(options, handlers, SessionCtor) {
                    const Ctor = SessionCtor || modules.ManagedOpenOcdSession || SamplingSession;
                    return new Ctor({ ...options, backendId: "xrdap", backend: "xrdap" }, handlers);
                }
            },

            rtt: {
                transportKind: "native-stream",
                createTransport({ clock, control, enqueue }) {
                    return new XrDapRttTransport(clock, control, enqueue);
                }
            }
        }
    };
}

module.exports = { createXrDapBackend, XRDAP_SETTING_KEYS };
