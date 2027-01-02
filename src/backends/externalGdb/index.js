"use strict";

const { HARDWARE_FEATURES, normalizeConnectionIdentity, normalizeEndpoint } = require("../contract");
const {
    normalizeExternalConfiguration,
    normalizeExternalTarget,
    resolveExternalSettings
} = require("../../services/externalDebugService");

const EXTERNAL_GDB_SETTING_KEYS = Object.freeze([
    "experimental.externalGdb.enabled",
    "experimental.externalGdb.target",
    "experimental.externalGdb.connectionMode"
]);

const SUPPORTED_EXTERNAL_FEATURES = new Set([
    "attachDebug",
    "variables",
    "variableWrite",
    "runtimeVariables",
    "peripherals",
    "rtos",
    "dataBreakpoints"
]);

/**
 * Wraps the explicit external GDB server backend (`servertype: "external"`) behind the unified SPI.
 * Supports attach-only debugging over TCP (local or remote/Wi-Fi GDB RSP servers) with persistent probe hold.
 * @param {any} host
 * @param {{ vscode: any }} modules
 */
function createExternalGdbBackend(host, { vscode }) {
    function resourceConfig(folder) {
        const targetFolder = folder || vscode.workspace.workspaceFolders?.[0];
        return targetFolder
            ? vscode.workspace.getConfiguration("emberprobe", targetFolder.uri)
            : vscode.workspace.getConfiguration("emberprobe");
    }

    return {
        id: "external-gdb",
        displayName: "External GDB Server",
        activationMode: "explicit-external",
        priority: 50,
        transportKinds: ["tcp"],
        settingKeys: EXTERNAL_GDB_SETTING_KEYS,
        validateSettings(settings) {
            const externalTarget = settings["experimental.externalGdb.target"];
            if (externalTarget) normalizeExternalTarget(externalTarget);
        },
        exclusivity: {
            holdsPhysicalProbe: true,
            persistentHold: true,
            incompatibleWithActive: []
        },

        resolveCapabilities(context = {}) {
            const cfg = resourceConfig(context.folder);
            const enabled = cfg.get("experimental.externalGdb.enabled", false) === true;
            return Object.fromEntries(
                HARDWARE_FEATURES.map((feature) => {
                    if (!SUPPORTED_EXTERNAL_FEATURES.has(feature)) {
                        return [
                            feature,
                            {
                                state: "unsupported",
                                backend: "external-gdb",
                                providerId: "external-gdb",
                                reason: "backend.externalUnsupported",
                                action: null
                            }
                        ];
                    }
                    return [
                        feature,
                        enabled
                            ? {
                                  state: "available",
                                  backend: "external-gdb",
                                  providerId: "external-gdb",
                                  reason: null,
                                  action: null
                              }
                            : {
                                  state: "blocked",
                                  backend: "external-gdb",
                                  providerId: "external-gdb",
                                  reason: "backend.externalDisabled",
                                  action: null
                              }
                    ];
                })
            );
        },

        connectionIdentity(connection) {
            return normalizeConnectionIdentity({
                backendId: "external-gdb",
                transportKind: connection?.kind === "dap" ? "dap" : "tcp",
                endpoint: connection?.gdbTarget ? `tcp:${connection.gdbTarget}` : undefined,
                sessionId: connection?.sessionId,
                workspace: connection?.workspace,
                anonymous: false
            });
        },

        facets: {
            discovery: {
                staticEndpoints: true,
                async discoverEndpoints(context = {}) {
                    const cfg = resourceConfig(context.folder);
                    if (cfg.get("experimental.externalGdb.enabled", false) !== true) return [];
                    const rawTarget = cfg.get("experimental.externalGdb.target", "");
                    if (!rawTarget) return [];
                    const target = normalizeExternalTarget(rawTarget);
                    return [
                        normalizeEndpoint({
                            transportKind: "tcp",
                            endpoint: `tcp:${target}`,
                            discoverySource: "external",
                            label: `External GDB (${target})`
                        })
                    ];
                }
            },

            debug: {
                mode: "external-gdb",
                capabilities: Object.freeze({
                    multicore: false,
                    rtos: true,
                    dataBreakpoints: true,
                    requiresStopEpoch: true,
                    supportsRestart: false,
                    runtimeRead: false,
                    supportsMonitorCommands: false,
                    preProgrammedByServer: false
                }),
                matchesConfiguration(config) {
                    return config?.servertype === "external";
                },
                matchesSession(session) {
                    return Boolean(
                        session?.configuration?.servertype === "external" || host._externalDebug?.matches?.(session)
                    );
                },
                resolveSettings(folder) {
                    return resolveExternalSettings(resourceConfig(folder));
                },
                normalizeConfiguration(config, internal = false) {
                    return normalizeExternalConfiguration(config, internal);
                },
                service() {
                    return host._externalDebug;
                }
            }
        }
    };
}

module.exports = { createExternalGdbBackend, EXTERNAL_GDB_SETTING_KEYS };
