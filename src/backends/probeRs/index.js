"use strict";

const { HARDWARE_FEATURES, DEFAULT_SAMPLING_LIMITS, normalizeConnectionIdentity } = require("../contract");
const { SamplingSession } = require("../../samplingSession");
const { clampSamplingIntervalMs } = require("../../samplingFrequency");
const { NativeDebugSession } = require("../../services/nativeDebug");
const { reasonAction } = require("../../services/samplingConfiguration");
const { NativeRttTransport } = require("./rttTransport");

const KEY_ALIASES = {
    chipInfo: "chip",
    faultRead: "fault",
    flashVerify: "flash",
    attachDebug: "debug",
    variableWrite: "variables",
    runtimeVariables: "variables"
};

function createProbeRsBackend(host, { vscode }) {
    const config = () => vscode.workspace.getConfiguration("emberprobe");
    const options = async () => {
        const { cwd } = host._commandContext();
        return { isolated: true, cwd, ...(await host._nativeSamplingService.prepareStandalone(cwd)) };
    };
    const makeSession = (prepared, handlers, SessionCtor = SamplingSession) =>
        new SessionCtor({ ...prepared, backendId: "probe-rs" }, handlers);
    return {
        id: "probe-rs",
        displayName: "probe-rs",
        activationMode: "workspace-selected",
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
        resolveCapabilities() {
            const reasons = host._samplingConfiguration?.nativeReasons(config()) || {};
            return Object.fromEntries(
                HARDWARE_FEATURES.map((feature) => {
                    const reason =
                        reasons[KEY_ALIASES[feature] || feature] ||
                        (feature === "multicoreDebug" ? "backend.debugSingleCore" : null);
                    const action =
                        reasonAction[reason] ||
                        (reason && !["flash", "flashVerify"].includes(feature) ? "switchToOpenOcd" : null);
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
                    selectCommand: "mcu-vscode.selectProbeRsChip"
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
        isConnectionCurrent(session) {
            return host._nativeSamplingService.isCurrent(session.options);
        },
        facets: {
            discovery: {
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
            },
            sampling: {
                workerFactoryId: "probe-rs",
                limits: () => DEFAULT_SAMPLING_LIMITS,
                async prepareOptions(context) {
                    const prepared = await options();
                    context.assertActive?.();
                    return {
                        ...prepared,
                        intervalMs: clampSamplingIntervalMs(context.intervalMs, context.fallbackIntervalMs),
                        adaptiveAdapterSpeed: context.adaptiveAdapterSpeed ?? "sampling"
                    };
                },
                createSession: makeSession
            },
            flash: {
                download(request, onProgress) {
                    return host._flashService.download(vscode, { ...request, backend: "probe-rs" }, onProgress);
                }
            },
            debug: {
                mode: "gdb-server",
                capabilities: {
                    multicore: false,
                    rtos: false,
                    preProgrammedByServer: true,
                    runtimeRead: true,
                    supportsMonitorCommands: false
                },
                createServer(prepared, handlers, overrides = {}) {
                    const Server = overrides.NativeDebugSession || NativeDebugSession;
                    return new Server({ ...prepared, backendId: "probe-rs" }, handlers);
                }
            },
            rtt: {
                transportKind: "native-stream",
                createTransport: ({ clock }) => new NativeRttTransport(clock),
                async prepareOwnSessionOptions() {
                    return { ...(await options()), adaptiveAdapterSpeed: false, intervalMs: 10000 };
                },
                createOwnSession: makeSession
            },
            chipInfo: {
                read({ cwd }) {
                    return host._nativeSamplingService.readChip(cwd);
                }
            }
        }
    };
}

module.exports = { createProbeRsBackend };
