"use strict";

const { randomUUID } = require("crypto");
const { HARDWARE_FEATURES, normalizeConnectionIdentity, normalizeEndpoint } = require("../contract");
const { SamplingSession } = require("../../samplingSession");
const { clampSamplingIntervalMs } = require("../../samplingFrequency");
const { normalizeAdapterSpeed } = require("../../hardware/probeConnection");
const { CACHE_KEYS } = require("../../cacheKeys");
const { isSerialTransportAvailable, normalizeSerialPortName } = require("../../nearDapSerial");
const { discoverNearDapProbes } = require("../../nearDapDiscovery");
const { NearDapSamplingSession, NEAR_DAP_SAMPLING_LIMITS, NEAR_DAP_CAPABILITIES } = require("../../nearDapSession");
const { downloadNearDapFlash, withNearDapFlashEndpoint } = require("../../nearDapFlash");
const { DEFAULT_UNLIMITED_FREQUENCY_HZ } = require("../../nearDapPlan");
const {
    DEFAULT_HIGH_BAUD,
    DEFAULT_SLE_INTERVAL,
    DEFAULT_WIFI_PORT,
    normalizeNearDapPeer,
    parseNearDapWifiHost
} = require("../../nearDapProtocol");

const NEAR_DAP_SETTING_KEYS = Object.freeze([
    "nearDap.port",
    "nearDap.mode",
    "nearDap.peer",
    "nearDap.peerSave",
    "nearDap.wifiHost",
    "nearDap.baudrate",
    "nearDap.sleInterval",
    "nearDap.unlimitedFrequencyHz",
    "nearDap.memoryAp"
]);

const SUPPORTED_NEAR_DAP_FEATURES = new Set([
    "sampling",
    "flash",
    "flashVerify",
    "variables",
    "variableWrite",
    "runtimeVariables",
    "peripherals",
    "chipInfo",
    "targetControl",
    "faultRead"
]);

function isAutoPort(port) {
    return String(port || "").toLowerCase() === "auto";
}

function readNearDapSettings(cfg) {
    const port = normalizeSerialPortName(cfg?.get?.("nearDap.port", ""));
    const rawMode = String(cfg?.get?.("nearDap.mode", "sle") || "sle")
        .trim()
        .toLowerCase();
    const mode = rawMode === "wired" ? "wired" : rawMode === "wifi" ? "wifi" : "sle";
    const rawPeer = String(cfg?.get?.("nearDap.peer", "") || "").trim();
    let peer = "";
    let peerError = null;
    if (rawPeer) {
        try {
            peer = normalizeNearDapPeer(rawPeer);
        } catch (error) {
            peerError = error;
        }
    }
    const peerSave = cfg?.get?.("nearDap.peerSave", false) === true;
    const rawWifiHost = String(cfg?.get?.("nearDap.wifiHost", "") || "").trim();
    let wifiTarget = null;
    let wifiHostError = null;
    if (rawWifiHost) {
        try {
            wifiTarget = parseNearDapWifiHost(rawWifiHost);
        } catch (error) {
            wifiHostError = error;
        }
    }
    const baudrate = Number(cfg?.get?.("nearDap.baudrate", DEFAULT_HIGH_BAUD)) || DEFAULT_HIGH_BAUD;
    const rawIntv = Number(cfg?.get?.("nearDap.sleInterval", DEFAULT_SLE_INTERVAL));
    const sleInterval = Number.isInteger(rawIntv) && rawIntv >= 2 && rawIntv <= 0x0c80 ? rawIntv : DEFAULT_SLE_INTERVAL;
    const unlimitedFrequencyHz = Math.max(
        1,
        Math.min(
            50000,
            Math.round(
                Number(cfg?.get?.("nearDap.unlimitedFrequencyHz", DEFAULT_UNLIMITED_FREQUENCY_HZ)) ||
                    DEFAULT_UNLIMITED_FREQUENCY_HZ
            )
        )
    );
    const rawAp = Number(cfg?.get?.("nearDap.memoryAp", 0));
    const memoryAp = Number.isInteger(rawAp) && rawAp >= 0 && rawAp <= 255 ? rawAp : 0;

    let clockKhz = 8000;
    try {
        const configured =
            normalizeAdapterSpeed(cfg?.get?.("samplingAdapterSpeedKhz", 0) ?? 0) ||
            normalizeAdapterSpeed(cfg?.get?.("adapterSpeedKhz", 0) ?? 0);
        if (configured > 0) clockKhz = Math.min(20000, Math.max(1000, configured));
    } catch {
        clockKhz = 8000;
    }

    return {
        port,
        mode,
        wireless: mode === "sle",
        wifi: mode === "wifi",
        peer,
        peerError,
        peerSave,
        wifiHostRaw: rawWifiHost,
        wifiTarget,
        wifiHost: wifiTarget?.host || "",
        wifiPort: wifiTarget?.port || DEFAULT_WIFI_PORT,
        wifiAddress: wifiTarget?.address || "",
        wifiHostError,
        baudrate,
        sleInterval,
        unlimitedFrequencyHz,
        memoryAp,
        clockKhz,
        clockHz: clockKhz * 1000
    };
}

function buildNearDapSessionOptions(host, s, ctx = {}, resolvedPort = "", fallbackAutoPort = "") {
    if (s.wifi && s.wifiHostError) throw s.wifiHostError;
    if (s.wireless && s.peerError) throw s.peerError;
    const port = s.wifi ? "" : resolvedPort || (isAutoPort(s.port) ? fallbackAutoPort : s.port);
    const target = ctx.target || host._context?.workspaceState?.get(CACHE_KEYS.mcuCore) || "cortex-m";
    const nearDapSessionId = randomUUID();
    const selectionIdentity = s.wifi
        ? {
              kind: "tcp",
              endpoint: s.wifiTarget ? `tcp:${s.wifiTarget.canonical}` : "",
              anonymous: true,
              sessionId: nearDapSessionId
          }
        : {
              kind: "serial",
              endpoint: `serial:${port}`,
              anonymous: true,
              sessionId: nearDapSessionId
          };
    return {
        backendId: "near-dap",
        backend: "near-dap",
        isolated: true,
        port,
        mode: s.mode,
        wireless: s.wireless,
        wifi: s.wifi,
        peer: s.peer,
        peerSave: s.peerSave,
        wifiHost: s.wifiHost,
        wifiPort: s.wifiPort,
        highBaudrate: s.baudrate,
        sleInterval: s.sleInterval,
        unlimitedFrequencyHz: s.unlimitedFrequencyHz,
        memoryAp: s.memoryAp,
        clockKhz: s.clockKhz,
        clockHz: s.clockHz,
        target,
        nearDapSessionId,
        capabilities: NEAR_DAP_CAPABILITIES,
        limits: NEAR_DAP_SAMPLING_LIMITS,
        selectionIdentity
    };
}

function resolveNearDapCapabilities(s, available) {
    const blockedReason = s.wifi ? "backend.nearDapWifiHostRequired" : "backend.nearDapPortRequired";
    return Object.fromEntries(
        HARDWARE_FEATURES.map((feature) => {
            if (!SUPPORTED_NEAR_DAP_FEATURES.has(feature)) {
                return [
                    feature,
                    {
                        state: "unsupported",
                        backend: "near-dap",
                        providerId: "near-dap",
                        reason: "backend.nearDapUnsupported",
                        action: null
                    }
                ];
            }
            return [
                feature,
                available
                    ? {
                          state: "available",
                          backend: "near-dap",
                          providerId: "near-dap",
                          reason: null,
                          action: null
                      }
                    : {
                          state: "blocked",
                          backend: "near-dap",
                          providerId: "near-dap",
                          reason: blockedReason,
                          action: null
                      }
            ];
        })
    );
}

function resolveNearDapConnectionIdentity(s, options = {}) {
    const mode = options.mode || (options.wifi ? "wifi" : options.wireless === false ? "wired" : s.mode);
    if (mode === "wifi") {
        const hostAddr = options.wifiHost || s.wifiHost;
        const tcpPort = Number(options.wifiPort) || s.wifiPort || DEFAULT_WIFI_PORT;
        const endpoint = hostAddr ? `tcp:${hostAddr.includes(":") ? `[${hostAddr}]` : hostAddr}:${tcpPort}` : undefined;
        return normalizeConnectionIdentity({
            backendId: "near-dap",
            transportKind: "tcp",
            endpoint,
            probe: "near-dap",
            probeSerial: options.probeSerial || undefined,
            target: options.target || "cortex-m",
            sessionId: options.nearDapSessionId,
            anonymous: !options.probeSerial,
            settingsFingerprint: {
                mode: "wifi",
                wifiHost: hostAddr,
                wifiPort: tcpPort,
                memoryAp: options.memoryAp ?? 0,
                clockKhz: options.clockKhz || Math.round((options.clockHz || 8000000) / 1000)
            }
        });
    }
    const port = normalizeSerialPortName(options.port || s.port);
    return normalizeConnectionIdentity({
        backendId: "near-dap",
        transportKind: "serial",
        endpoint: port ? `serial:${port}` : undefined,
        probe: "near-dap",
        probeSerial: options.probeSerial || undefined,
        target: options.target || "cortex-m",
        sessionId: options.nearDapSessionId,
        anonymous: !options.probeSerial,
        settingsFingerprint: {
            port,
            mode,
            peer: options.peer || "",
            peerSave: options.peerSave === true,
            baudrate: options.highBaudrate || DEFAULT_HIGH_BAUD,
            sleInterval: options.sleInterval ?? DEFAULT_SLE_INTERVAL,
            memoryAp: options.memoryAp ?? 0,
            clockKhz: options.clockKhz || Math.round((options.clockHz || 8000000) / 1000)
        }
    });
}

function isNearDapSessionCurrent(s, session) {
    const opts = session?.options;
    if (!opts) return false;
    if (s.wifi) {
        return (
            Boolean(s.wifiTarget) &&
            opts.mode === "wifi" &&
            opts.wifiHost === s.wifiHost &&
            (Number(opts.wifiPort) || DEFAULT_WIFI_PORT) === s.wifiPort &&
            opts.memoryAp === s.memoryAp &&
            opts.clockKhz === s.clockKhz
        );
    }
    const portMatches = isAutoPort(s.port) ? Boolean(opts.port) : opts.port === s.port;
    return (
        Boolean(s.port) &&
        portMatches &&
        (opts.mode || (opts.wireless === false ? "wired" : "sle")) === s.mode &&
        opts.wireless === s.wireless &&
        (opts.peer || "") === s.peer &&
        Boolean(opts.peerSave) === s.peerSave &&
        opts.highBaudrate === s.baudrate &&
        opts.sleInterval === s.sleInterval &&
        opts.memoryAp === s.memoryAp &&
        opts.clockKhz === s.clockKhz
    );
}

function canKeepNearDapSession(s, available, session) {
    if (!available) return false;
    if (!session?.options) return true;
    const opts = session.options;
    if (s.wifi) {
        return (
            opts.mode === "wifi" &&
            opts.wifiHost === s.wifiHost &&
            (Number(opts.wifiPort) || DEFAULT_WIFI_PORT) === s.wifiPort &&
            opts.memoryAp === s.memoryAp
        );
    }
    const portMatches = isAutoPort(s.port) ? Boolean(opts.port) : opts.port === s.port;
    return (
        portMatches &&
        (opts.mode || (opts.wireless === false ? "wired" : "sle")) === s.mode &&
        opts.wireless === s.wireless &&
        (opts.peer || "") === s.peer &&
        Boolean(opts.peerSave) === s.peerSave &&
        opts.highBaudrate === s.baudrate &&
        opts.memoryAp === s.memoryAp
    );
}

/**
 * Hardware backend adapter for E528H-WS63 Near-DAP wireless SLE, high-speed wired, and Wi-Fi TCP probes.
 * Activates automatically as an overlay whenever `emberprobe.nearDap.port` is set (serial SLE/wired mode)
 * or `emberprobe.nearDap.mode === "wifi"` with `emberprobe.nearDap.wifiHost` set, providing high-speed
 * autonomous streaming (up to 48 slots), boosted Flash programming, chip info, and fault reads while
 * yielding to the primary backend (OpenOCD / probe-rs) during GDB Debug and RTT.
 *
 * @param {any} host
 * @param {{ vscode: any, isSerialAvailable?: () => boolean, discoverProbes?: Function, SessionClass?: any, transportFactory?: Function, bridgeFactory?: Function }} modules
 */
function createNearDapBackend(host, modules) {
    const { vscode } = modules;
    const checkSerialAvailable = modules.isSerialAvailable || isSerialTransportAvailable;
    const discoverProbes = modules.discoverProbes || discoverNearDapProbes;
    const DirectSession = modules.SessionClass || NearDapSamplingSession;
    let resolvedAutoPort = "";

    function currentSettings() {
        return readNearDapSettings(vscode.workspace.getConfiguration("emberprobe"));
    }

    function isAvailable() {
        const s = currentSettings();
        if (s.wifi) return Boolean(s.wifiTarget);
        return Boolean(s.port) && checkSerialAvailable();
    }

    async function resolvePort(ctx = {}) {
        const s = currentSettings();
        if (s.wifi || !s.port) return "";
        if (!isAutoPort(s.port)) return s.port;
        const found = (await discoverProbes({ force: ctx.force === true, highBaudrate: s.baudrate })) || [];
        if (found.length === 1) {
            resolvedAutoPort = found[0].port;
            return found[0].port;
        }
        if (found.length > 1) {
            throw Object.assign(
                new Error(
                    `Multiple Near-DAP ports found (${found.map((d) => d.port).join(", ")}); pick one in sidebar`
                ),
                { code: "NEARDAP_AMBIGUOUS_PORT", i18nKey: "neardap.ambiguousPort" }
            );
        }
        throw Object.assign(new Error("No connected Near-DAP serial probe detected"), {
            code: "NEARDAP_NOT_FOUND",
            i18nKey: "neardap.notFound"
        });
    }

    function buildSessionOptions(ctx = {}, resolvedPort = "") {
        return buildNearDapSessionOptions(host, currentSettings(), ctx, resolvedPort, resolvedAutoPort);
    }

    async function withDirectSession(options, task) {
        const session = new DirectSession({ ...options, isolated: false });
        let failure;
        let result;
        try {
            await session.start();
            result = await task(session);
        } catch (error) {
            failure = error;
        }
        const closed = await session.stop({ discardPending: true }).catch(() => false);
        if (closed === false) {
            throw Object.assign(new Error("Near-DAP connection has not closed", { cause: failure }), {
                code: "PROBE_EXIT_UNCONFIRMED"
            });
        }
        if (failure) throw failure;
        return result;
    }

    async function ensureDirectOptions(options) {
        return options?.port || options?.wifiHost ? options : buildSessionOptions(options, await resolvePort(options));
    }

    const discoveryFacet = {
        async prepareConnection(request = {}) {
            const s = currentSettings();
            if (s.wifi) {
                const opts = buildSessionOptions(request, "");
                if (!opts.wifiHost) {
                    throw Object.assign(new Error("Configure emberprobe.nearDap.wifiHost first"), {
                        code: "NEARDAP_WIFI_HOST_REQUIRED",
                        i18nKey: "backend.nearDapWifiHostRequired"
                    });
                }
                return opts;
            }
            const port = await resolvePort(request);
            const opts = buildSessionOptions(request, port);
            if (!opts.port) {
                throw Object.assign(new Error("Configure emberprobe.nearDap.port first"), {
                    code: "NEARDAP_PORT_REQUIRED",
                    i18nKey: "backend.nearDapPortRequired"
                });
            }
            return opts;
        },
        async discoverEndpoints(context = {}) {
            const s = currentSettings();
            if (s.wifi) {
                if (!s.wifiTarget) return [];
                return [
                    normalizeEndpoint({
                        transportKind: "tcp",
                        host: s.wifiTarget.host,
                        port: s.wifiTarget.port,
                        discoverySource: "manual",
                        family: "near-dap",
                        label: `Near-DAP (Wi-Fi ${s.wifiTarget.canonical})`
                    })
                ];
            }
            const shouldScan = Boolean(modules.discoverProbes) || context.scanSerial === true || isAutoPort(s.port);
            if (shouldScan && checkSerialAvailable()) {
                const extraPorts = s.port && !isAutoPort(s.port) ? [s.port] : [];
                const discovered =
                    (await discoverProbes({
                        force: context.force === true,
                        highBaudrate: s.baudrate,
                        busyPorts: context.busyPorts,
                        extraPorts
                    })) || [];
                if (discovered.length) {
                    if (discovered.length === 1 && isAutoPort(s.port)) resolvedAutoPort = discovered[0].port;
                    return discovered.map((device) =>
                        normalizeEndpoint({
                            transportKind: "serial",
                            path: device.port,
                            baudRate: s.baudrate,
                            discoverySource: "serial",
                            serial: device.localMac || undefined,
                            family: "near-dap",
                            label: device.name || `Near-DAP (${device.port} · ${s.mode.toUpperCase()})`
                        })
                    );
                }
            }
            if (!s.port || isAutoPort(s.port)) return [];
            return [
                normalizeEndpoint({
                    transportKind: "serial",
                    path: s.port,
                    baudRate: s.baudrate,
                    discoverySource: "serial",
                    family: "near-dap",
                    label: `Near-DAP (${s.port} · ${s.mode.toUpperCase()})`
                })
            ];
        }
    };

    return {
        id: "near-dap",
        displayName: "Near-DAP",
        activationMode: "auto-overlay",
        priority: 220,
        transportKinds: ["serial", "tcp"],
        settingKeys: NEAR_DAP_SETTING_KEYS,
        exclusivity: {
            holdsPhysicalProbe: true,
            persistentHold: false,
            incompatibleWithActive: ["debug", "rtt"]
        },

        match(facetName) {
            if (!isAvailable()) return { eligible: false };
            if (
                facetName === "sampling" ||
                facetName === "flash" ||
                facetName === "chipInfo" ||
                facetName === "fault"
            ) {
                return { eligible: true, priority: 220 };
            }
            return { eligible: false };
        },

        resolveCapabilities() {
            return resolveNearDapCapabilities(currentSettings(), isAvailable());
        },

        connectionIdentity(options = {}) {
            return resolveNearDapConnectionIdentity(currentSettings(), options);
        },

        isConnectionCurrent(session) {
            return isNearDapSessionCurrent(currentSettings(), session);
        },

        facets: {
            discovery: discoveryFacet,

            flash: {
                download(options, onProgress) {
                    return downloadNearDapFlash(
                        host,
                        vscode,
                        {
                            prepareConnection: (req) => discoveryFacet.prepareConnection(req),
                            connectionIdentity: (opts) => resolveNearDapConnectionIdentity(currentSettings(), opts),
                            transportFactory: modules.transportFactory,
                            bridgeFactory: modules.bridgeFactory
                        },
                        options,
                        onProgress
                    );
                },
                withEndpoint(options, task) {
                    return withNearDapFlashEndpoint(
                        {
                            ...options,
                            transportFactory: options?.transportFactory || modules.transportFactory,
                            bridgeFactory: options?.bridgeFactory || modules.bridgeFactory
                        },
                        task
                    );
                }
            },

            sampling: {
                workerFactoryId: "near-dap",
                isAvailable,
                limits: () => NEAR_DAP_SAMPLING_LIMITS,
                canHandle: () => isAvailable(),
                canKeepSession: ({ session }) => canKeepNearDapSession(currentSettings(), isAvailable(), session),
                async prepareOptions(ctx = {}) {
                    const s = currentSettings();
                    const port = s.wifi ? "" : await resolvePort(ctx);
                    ctx.assertActive?.();
                    const opts = buildSessionOptions(ctx, port);
                    if (s.wifi && !opts.wifiHost) {
                        throw Object.assign(new Error("Configure emberprobe.nearDap.wifiHost first"), {
                            code: "NEARDAP_WIFI_HOST_REQUIRED",
                            i18nKey: "backend.nearDapWifiHostRequired"
                        });
                    }
                    return {
                        ...opts,
                        intervalMs: clampSamplingIntervalMs(
                            ctx.intervalMs,
                            ctx.fallbackIntervalMs ?? 33,
                            NEAR_DAP_SAMPLING_LIMITS.minIntervalMs,
                            NEAR_DAP_SAMPLING_LIMITS.maxIntervalMs
                        )
                    };
                },
                createSession(options, handlers, SessionCtor = SamplingSession) {
                    const Ctor = SessionCtor || SamplingSession;
                    return new Ctor({ ...options, backendId: "near-dap" }, handlers);
                }
            },

            chipInfo: {
                async read(options) {
                    return withDirectSession(await ensureDirectOptions(options), (session) => session.readChipInfo());
                },
                async control(options, action) {
                    return withDirectSession(await ensureDirectOptions(options), (session) =>
                        session.controlTarget(action)
                    );
                }
            },

            fault: {
                async read(options, functionsProvider) {
                    const prepared = await ensureDirectOptions(options);
                    return withDirectSession(prepared, (session) =>
                        host._faultService.read(prepared, functionsProvider, () => session.readFaultInfo())
                    );
                }
            }
        }
    };
}

module.exports = { createNearDapBackend, readNearDapSettings, NEAR_DAP_SETTING_KEYS };
