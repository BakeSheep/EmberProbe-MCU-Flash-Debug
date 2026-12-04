"use strict";

const { HARDWARE_FEATURES, DEFAULT_SAMPLING_LIMITS } = require("../contract");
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
                    labelKey: "sb.mcuCore",
                    value: config().get("probeRsChip", ""),
                    required: true,
                    selectCommand: "mcu-vscode.selectProbeRsChip"
                }
            ];
        },
        isConnectionCurrent(session) {
            return host._nativeSamplingService.isCurrent(session.options);
        },
        facets: {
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
