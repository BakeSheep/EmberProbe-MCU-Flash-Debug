"use strict";
const { frontendConfiguration } = require("../../services/frontendSettings");

const { randomUUID } = require("crypto");
const {
    HARDWARE_FEATURES,
    backendError,
    normalizeConnectionIdentity,
    normalizeEndpoint,
    normalizeTelemetryMetrics
} = require("../contract");
const { createBridgedOpenOcdFacets } = require("../openocd/bridgedFacets");
const { SamplingSession } = require("../../samplingSession");
const { SYSTEM_CLOCK } = require("../../samplingClock");
const { clampSamplingIntervalMs } = require("../../samplingFrequency");
const { normalizeAdapterSpeed } = require("../../hardware/probeConnection");
const { CACHE_KEYS } = require("../../cacheKeys");
const { readExplicitSetting } = require("../../services/hardwareBackend");
const { detectWorkspace } = require("../../autoDetect");
const openocdScripts = require("../../openocdScripts");
const {
    isSerialTransportAvailable,
    normalizeSerialPortName,
    validateSerialPort
} = require("../../hardware/serialTransport");
const {
    canonicalPortKey,
    createPassiveWifiAnnounceListener,
    discoverNearDapProbes,
    discoverNearDapWifiProbes,
    formatNearDapDevice,
    isDedicatedNearDapCandidate,
    listCandidateSerialPorts,
    probeNearDapPort,
    recordNearDapPortCache
} = require("../../nearDapDiscovery");
const { NearDapSamplingSession, NEAR_DAP_SAMPLING_LIMITS, NEAR_DAP_CAPABILITIES } = require("../../nearDapSession");
const {
    NEAR_DAP_FLASH_PROBE,
    NEAR_DAP_FLASH_SPEED_KHZ,
    logicalNearDapEndpoint,
    nearDapFlashAuthorizationIdentity,
    openNearDapOpenOcdEndpoint,
    resolveNearDapSerialPort,
    withNearDapFlashEndpoint
} = require("../../nearDapFlash");
const { DEFAULT_UNLIMITED_FREQUENCY_HZ } = require("../../nearDapPlan");
const {
    DEFAULT_HIGH_BAUD,
    DEFAULT_SLE_INTERVAL,
    DEFAULT_WIFI_PORT,
    STREAM_MAX_RATE_HZ,
    classifyRssiLevel,
    normalizeNearDapPeer,
    parseNearDapWifiHost
} = require("../../nearDapProtocol");
const { boardMac, createDeviceRegistry } = require("./deviceRegistry");
const { buildPassiveCards } = require("./cards");
const { NearDapActions } = require("./actions");
const { createFlashKeepAlive, createDirectKeepAlive, createSamplingKeepAlive } = require("./flashKeepAlive");

const NEAR_DAP_SETTING_KEYS = Object.freeze([
    "nearDap.port",
    "nearDap.mode",
    "nearDap.peer",
    "nearDap.peerSave",
    "nearDap.wifiHost",
    "nearDap.baudrate",
    "nearDap.sleInterval",
    "nearDap.flashKeepAliveMs",
    "nearDap.unlimitedFrequencyHz",
    "nearDap.memoryAp"
]);

const ALLOWED_BAUDRATES = new Set([115200, 460800, 921600, 1500000, 2000000]);

const SUPPORTED_NEAR_DAP_FEATURES = new Set([
    "sampling",
    "flash",
    "flashVerify",
    "debug",
    "attachDebug",
    "rtt",
    "variables",
    "variableWrite",
    "runtimeVariables",
    "peripherals",
    "chipInfo",
    "targetControl",
    "faultRead",
    "rtos",
    "targetScan",
    "autoDetect"
]);

function isAutoPort(port) {
    return String(port || "").toLowerCase() === "auto";
}

function readNearDapSetting(cfg, saved, key, field, fallback) {
    const explicit = readExplicitSetting(cfg, key);
    if (explicit !== undefined) return explicit;
    if (saved && Object.prototype.hasOwnProperty.call(saved, field) && saved[field] !== undefined) {
        return saved[field];
    }
    return cfg?.get?.(key, fallback) ?? fallback;
}

function readNearDapSettings(cfg, workspaceState = null) {
    const saved = workspaceState?.get?.(CACHE_KEYS.nearDapSelection) || null;
    const port = normalizeSerialPortName(readNearDapSetting(cfg, saved, "nearDap.port", "port", ""));
    const rawMode = String(readNearDapSetting(cfg, saved, "nearDap.mode", "mode", "sle") || "sle")
        .trim()
        .toLowerCase();
    const mode = rawMode === "wired" ? "wired" : rawMode === "wifi" ? "wifi" : "sle";
    const rawPeer = String(readNearDapSetting(cfg, saved, "nearDap.peer", "peer", "") || "").trim();
    let peer = "";
    let peerError = null;
    if (rawPeer) {
        try {
            peer = normalizeNearDapPeer(rawPeer);
        } catch (error) {
            peerError = error;
        }
    }
    const peerSave = readNearDapSetting(cfg, saved, "nearDap.peerSave", "peerSave", false) === true;
    const rawWifiHost = String(readNearDapSetting(cfg, saved, "nearDap.wifiHost", "wifiHost", "") || "").trim();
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
    const keepAlive = cfg?.get?.("nearDap.flashKeepAliveMs", 30000) ?? 30000;
    const rawIntv = Number(cfg?.get?.("nearDap.sleInterval", DEFAULT_SLE_INTERVAL));
    const sleInterval = Number.isInteger(rawIntv) && rawIntv >= 2 && rawIntv <= 0x0c80 ? rawIntv : DEFAULT_SLE_INTERVAL;
    const unlimitedFrequencyHz = Math.max(
        1,
        Math.min(
            STREAM_MAX_RATE_HZ,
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
        expectedLocalMac:
            mode === "wifi"
                ? saved?.wifiHost === wifiTarget?.canonical
                    ? boardMac(saved?.wifiMac)
                    : ""
                : port && canonicalPortKey(saved?.port || "") === canonicalPortKey(port)
                  ? boardMac(saved?.serialMac)
                  : "",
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
        flashKeepAliveMs: Number.isInteger(keepAlive) && keepAlive >= 0 && keepAlive <= 120000 ? keepAlive : 0,
        sleInterval,
        unlimitedFrequencyHz,
        memoryAp,
        clockKhz,
        clockHz: clockKhz * 1000
    };
}

function normalizeNearDapSetting(key, value) {
    if (typeof value !== "string") return value;
    if (key === "nearDap.mode") return value.trim().toLowerCase();
    if (key === "nearDap.port" || key === "nearDap.peer" || key === "nearDap.wifiHost") return value.trim();
    return value;
}

function validateNearDapSettings(settings = {}) {
    if (settings["nearDap.mode"] !== undefined) {
        const mode = String(settings["nearDap.mode"] || "").trim();
        if (!["sle", "wired", "wifi"].includes(mode)) {
            throw Object.assign(new Error("Invalid nearDap.mode; use sle, wired, or wifi"), {
                code: "INVALID_CONFIG_VALUE"
            });
        }
    }
    if (settings["nearDap.port"] !== undefined) {
        validateSerialPort(settings["nearDap.port"], "Near-DAP serial");
    }
    if (settings["nearDap.peer"] !== undefined && String(settings["nearDap.peer"]).trim()) {
        normalizeNearDapPeer(settings["nearDap.peer"]);
    }
    if (settings["nearDap.wifiHost"] !== undefined && String(settings["nearDap.wifiHost"]).trim()) {
        parseNearDapWifiHost(settings["nearDap.wifiHost"]);
    }
    if (settings["nearDap.baudrate"] !== undefined && !ALLOWED_BAUDRATES.has(Number(settings["nearDap.baudrate"]))) {
        throw Object.assign(new Error("Unsupported nearDap.baudrate value"), { code: "INVALID_CONFIG_VALUE" });
    }
    const keepAlive = settings["nearDap.flashKeepAliveMs"];
    if (keepAlive !== undefined && (!Number.isInteger(keepAlive) || keepAlive < 0 || keepAlive > 120000)) {
        throw Object.assign(new Error("nearDap.flashKeepAliveMs must be an integer between 0 and 120000"), {
            code: "INVALID_CONFIG_VALUE"
        });
    }
    if (settings["nearDap.sleInterval"] !== undefined) {
        const n = Number(settings["nearDap.sleInterval"]);
        if (!Number.isInteger(n) || n < 2 || n > 0x0c80) {
            throw Object.assign(new Error("nearDap.sleInterval must be an integer between 2 and 3200"), {
                code: "INVALID_CONFIG_VALUE"
            });
        }
    }
    if (settings["nearDap.unlimitedFrequencyHz"] !== undefined) {
        const n = Number(settings["nearDap.unlimitedFrequencyHz"]);
        if (!Number.isInteger(n) || n < 1 || n > STREAM_MAX_RATE_HZ) {
            throw Object.assign(
                new Error(`nearDap.unlimitedFrequencyHz must be an integer between 1 and ${STREAM_MAX_RATE_HZ}`),
                { code: "INVALID_CONFIG_VALUE" }
            );
        }
    }
    if (settings["nearDap.memoryAp"] !== undefined) {
        const n = Number(settings["nearDap.memoryAp"]);
        if (!Number.isInteger(n) || n < 0 || n > 255) {
            throw Object.assign(new Error("nearDap.memoryAp must be an integer between 0 and 255"), {
                code: "INVALID_CONFIG_VALUE"
            });
        }
    }
}

function buildNearDapConnectionOptions(
    host,
    s,
    ctx = {},
    resolvedPort = "",
    fallbackAutoPort = "",
    { includeSessionId = false } = {}
) {
    if (s.wifi && s.wifiHostError) throw s.wifiHostError;
    if (s.wireless && s.peerError) throw s.peerError;
    const port = s.wifi ? "" : resolvedPort || (isAutoPort(s.port) ? fallbackAutoPort : s.port);
    const target = ctx.target || host._context?.workspaceState?.get(CACHE_KEYS.mcuCore) || "cortex-m";
    const nearDapSessionId = includeSessionId ? randomUUID() : undefined;
    const selectionIdentity = s.wifi
        ? {
              kind: "tcp",
              endpoint: s.wifiTarget ? `tcp:${s.wifiTarget.canonical}` : "",
              anonymous: true,
              ...(nearDapSessionId ? { sessionId: nearDapSessionId } : {})
          }
        : {
              kind: "serial",
              endpoint: port ? `serial:${port}` : "",
              anonymous: true,
              ...(nearDapSessionId ? { sessionId: nearDapSessionId } : {})
          };
    return {
        backendId: "near-dap",
        backend: "near-dap",
        isolated: true,
        port,
        mode: s.mode,
        nearDapMode: s.mode,
        ...(s.expectedLocalMac ? { expectedLocalMac: s.expectedLocalMac } : {}),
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
        ...(nearDapSessionId ? { nearDapSessionId } : {}),
        capabilities: NEAR_DAP_CAPABILITIES,
        limits: NEAR_DAP_SAMPLING_LIMITS,
        selectionIdentity
    };
}

function resolveNearDapCapabilities(s, available) {
    const blockedReason = s.wifi ? "backend.nearDapWifiHostRequired" : "backend.nearDapPortRequired";
    const configureAction = { labelKey: "neardap.quickConfig", command: "mcu-vscode.nearDapConfigure" };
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
                        action: "switchToOpenOcd"
                    }
                ];
            }
            if (feature === "targetScan" || feature === "autoDetect") {
                return [
                    feature,
                    {
                        state: "available",
                        backend: "near-dap",
                        providerId: "near-dap",
                        reason: null,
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
                          area: "config",
                          action: configureAction
                      }
            ];
        })
    );
}

function resolveNearDapOptionMode(options, fallbackMode = "sle") {
    const explicit = options?.nearDapMode;
    if (explicit === "wired" || explicit === "sle" || explicit === "wifi") return explicit;
    if (options?.mode === "wired" || options?.mode === "sle" || options?.mode === "wifi") return options.mode;
    if (options?.wifi === true) return "wifi";
    if (options?.wireless === false) return "wired";
    if (options?.wireless === true) return "sle";
    return fallbackMode;
}

function resolveNearDapConnectionIdentity(s, options = {}) {
    const mode = resolveNearDapOptionMode(options, s.mode);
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
                ...(options.expectedLocalMac ? { localMac: options.expectedLocalMac } : {}),
                wifiHost: hostAddr,
                wifiPort: tcpPort,
                memoryAp: options.memoryAp ?? 0,
                clockKhz: options.clockKhz || Math.round((options.clockHz || 8000000) / 1000)
            }
        });
    }
    const port = normalizeSerialPortName(resolveNearDapSerialPort(options) || s.port);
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
            ...(options.expectedLocalMac ? { localMac: options.expectedLocalMac } : {}),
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
    if (
        s.expectedLocalMac &&
        (opts.expectedLocalMac || session.stats?.()?.nearDapLink?.localMac) !== s.expectedLocalMac
    )
        return false;
    const optionMode = resolveNearDapOptionMode(opts, "");
    if (s.wifi) {
        return (
            Boolean(s.wifiTarget) &&
            optionMode === "wifi" &&
            opts.wifiHost === s.wifiHost &&
            (Number(opts.wifiPort) || DEFAULT_WIFI_PORT) === s.wifiPort &&
            opts.memoryAp === s.memoryAp &&
            opts.clockKhz === s.clockKhz
        );
    }
    const sessionPort = resolveNearDapSerialPort(opts);
    const portMatches = isAutoPort(s.port) ? Boolean(sessionPort) : sessionPort === s.port;
    return (
        Boolean(s.port) &&
        portMatches &&
        optionMode === s.mode &&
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
    if (
        s.expectedLocalMac &&
        (opts.expectedLocalMac || session.stats?.()?.nearDapLink?.localMac) !== s.expectedLocalMac
    )
        return false;
    const optionMode = resolveNearDapOptionMode(opts, "");
    if (s.wifi) {
        return (
            optionMode === "wifi" &&
            opts.wifiHost === s.wifiHost &&
            (Number(opts.wifiPort) || DEFAULT_WIFI_PORT) === s.wifiPort &&
            opts.memoryAp === s.memoryAp
        );
    }
    const sessionPort = resolveNearDapSerialPort(opts);
    const portMatches = isAutoPort(s.port) ? Boolean(sessionPort) : sessionPort === s.port;
    return (
        portMatches &&
        optionMode === s.mode &&
        opts.wireless === s.wireless &&
        (opts.peer || "") === s.peer &&
        Boolean(opts.peerSave) === s.peerSave &&
        opts.highBaudrate === s.baudrate &&
        opts.memoryAp === s.memoryAp
    );
}

function buildNearDapTelemetryMetrics(stats, t) {
    const link = stats?.nearDapLink;
    if (!link) return [];
    const modeKey = link.mode === "wifi" ? "wifi" : link.mode === "wired" ? "wired" : "sle";
    const metrics = [
        {
            id: "neardap-mode",
            label: t("neardap.connectionField"),
            value: t(`neardap.modeShort.${modeKey}`),
            severity: "info"
        }
    ];
    const rssi = (modeKey === "wifi" ? link.wifiRssi : modeKey === "sle" ? link.sleRssi : null) ?? link.rssi;
    if (typeof rssi === "number" && Number.isFinite(rssi) && rssi < 0) {
        const level = classifyRssiLevel(rssi);
        metrics.push({
            id: "neardap-rssi",
            label: t(`neardap.rssi.${level}`),
            value: `${rssi} dBm`,
            severity: level === "weak" ? "warning" : "info"
        });
    }
    return metrics;
}

function verifyNearDapEndpointIdentity(endpoint, plan, prepared) {
    const expectedEndpoint = logicalNearDapEndpoint(prepared || plan);
    if (expectedEndpoint && endpoint?.endpoint !== expectedEndpoint) return false;
    if (resolveNearDapOptionMode(prepared || plan) !== "wifi") {
        const expectedPeer = String(prepared?.peer || "").trim();
        if (expectedPeer && expectedPeer !== "ANY" && endpoint?.status?.peerMac) {
            if (String(endpoint.status.peerMac).toUpperCase() !== expectedPeer.toUpperCase()) return false;
        }
    }
    return true;
}

function createNearDapDiscoveryFacet({
    host,
    vscode,
    currentSettings,
    prepareConnection,
    scanActiveBoards,
    discoverWifiProbes,
    probeNewAttachments,
    registry,
    replaceWifi,
    actions,
    cache,
    clock,
    t
}) {
    const seenAttachments = new Set();
    function inventory() {
        const session = host._sampling?.session;
        if (session?.options?.backendId === "near-dap") {
            registry.observeSession(session.stats?.()?.nearDapLink, resolveNearDapSerialPort(session.options));
        }
        const s = currentSettings();
        return { s, routes: registry.resolve(s) };
    }
    return {
        supportedFamilies: [],
        prepareConnection,
        async detectConnectedHardware(context = {}) {
            if (host._sampling?.session?.options?.backendId === "near-dap") return true;
            if (host._probeCoordinator?.anyActive?.()) {
                return registry.resolve(currentSettings()).length > 0;
            }
            const s = currentSettings();
            const timeoutMs =
                Number.isFinite(context.timeoutMs) && context.timeoutMs > 0 ? Number(context.timeoutMs) : 450;
            const serialTask = scanActiveBoards({ force: false, includeWifi: false, probeGeneric: false })
                .then((boards) => Array.isArray(boards) && boards.length > 0)
                .catch(() => false);
            const generation = cache.scanGeneration;
            const wifiTask = discoverWifiProbes({
                timeoutMs: Math.min(400, timeoutMs),
                hintHosts: registry.getWifiHintHosts(s.wifiTarget?.canonical),
                clock
            })
                .then((found) => {
                    if (generation !== cache.scanGeneration) return false;
                    const list = Array.isArray(found) ? found : [];
                    replaceWifi(list);
                    return list.length > 0;
                })
                .catch(() => false);
            const [hasSerial, hasWifi] = await Promise.all([serialTask, wifiTask]);
            return hasSerial || hasWifi;
        },
        onSerialAttachments(attachments) {
            const currentKeys = new Set();
            const knownPorts = new Set(registry.serialBoards().map((b) => canonicalPortKey(b.port)));
            const busy = Boolean(host._probeCoordinator?.anyActive?.());
            const newlyAttached = [];
            for (const att of attachments) {
                const portKey = canonicalPortKey(att?.port);
                if (!portKey) continue;
                const attKey = `${portKey}|${att.attachmentId || ""}`;
                currentKeys.add(attKey);
                if (!seenAttachments.has(attKey)) {
                    if (knownPorts.has(portKey)) {
                        seenAttachments.add(attKey);
                    } else if (!busy) {
                        seenAttachments.add(attKey);
                        newlyAttached.push({ ...att, attachmentKey: attKey });
                    }
                }
            }
            for (const key of [...seenAttachments]) {
                if (!currentKeys.has(key)) seenAttachments.delete(key);
            }
            if (newlyAttached.length) {
                return probeNewAttachments(newlyAttached, seenAttachments).catch(() => {});
            }
        },
        /** @param {{ activeBackendId?: string, systemInventory?: any, systemInventoryPromise?: Promise<any> }} [context] */
        async listPassiveProbes(context = {}) {
            const { activeBackendId } = context;
            const previous = registry.serialBoards();
            const scan = context.systemInventory || (await context.systemInventoryPromise?.catch(() => null));
            const attachments = scan && scan.current !== false ? (scan.inventory ?? scan).serialAttachments : null;
            if (Array.isArray(attachments)) {
                registry.reconcileUsb(attachments, previous);
            }
            const cards = buildPassiveCards({ ...inventory(), activeBackendId, t });
            if (activeBackendId === "near-dap") {
                return { available: true, devices: [], cards };
            }
            return cards;
        },
        async selectProbe(device) {
            const id = String(device?.id || "");
            const route = inventory().routes.find((d) => d.id === id);
            if (!route || route.blocked)
                throw backendError("PROBE_SELECTION_INVALID", "Invalid Near-DAP device identifier");
            // Selecting a card only selects its existing mode in EmberProbe — never mutates hardware!
            await actions.selectWorkspaceRoute(route);
            host._backendRouter?.observeConfiguration?.();
            host.connectionConfigurationChanged?.();
            await host.updateView?.();
        },
        async handleCardAction({ actionId, action }) {
            if (actionId === "configure") {
                const context = action?.payload || {};
                if (context.mac) {
                    const current = inventory().routes.find((d) => d.id === context.deviceId);
                    if (
                        !current ||
                        current.mac !== context.mac ||
                        (context.port && current.board?.port !== context.port) ||
                        (context.endpoint && current.wifi?.endpoint !== context.endpoint)
                    ) {
                        throw actions.changedError();
                    }
                    return actions.configureConnection({
                        ...context,
                        board: current.board,
                        wifi: current.wifi
                    });
                }
                return actions.configureConnection(context);
            }
            throw backendError("PROBE_ACTION_UNSUPPORTED", `Unsupported Near-DAP card action: ${actionId}`);
        },
        async refreshDiscovery() {
            if (host._probeCoordinator?.anyActive?.()) return false;
            await scanActiveBoards({ force: true, includeWifi: true });
            return true;
        },
        async scanTargets({ withLease }) {
            return withLease(async () => {
                await scanActiveBoards({ force: true, includeWifi: true });
                return {
                    state: "complete",
                    target: host._context?.workspaceState?.get(CACHE_KEYS.mcuCore) || "",
                    readings: []
                };
            });
        },
        async discoverEndpoints() {
            const { s, routes } = inventory();
            const endpoints = [];
            for (const d of routes) {
                if (d.mode === "idle") continue;
                const base = {
                    family: "near-dap",
                    deviceId: d.id,
                    serial: d.mac || undefined,
                    anonymous: true,
                    label: "Near-DAP " + d.mac + " (" + d.mode + ")"
                };
                if (d.mode === "wifi") {
                    if (!d.wifi?.endpoint) continue;
                    const { host, port } = parseNearDapWifiHost(d.wifi.endpoint);
                    endpoints.push(
                        normalizeEndpoint({ ...base, transportKind: "tcp", host, port, discoverySource: "scan" })
                    );
                } else if (d.board?.port) {
                    endpoints.push(
                        normalizeEndpoint({
                            ...base,
                            transportKind: "serial",
                            path: d.board.port,
                            baudRate: s.baudrate,
                            discoverySource: "serial"
                        })
                    );
                }
            }
            if (!routes.length) {
                if (s.wifi && s.wifiTarget)
                    endpoints.push(
                        normalizeEndpoint({
                            family: "near-dap",
                            transportKind: "tcp",
                            host: s.wifiHost,
                            port: s.wifiPort,
                            discoverySource: "manual"
                        })
                    );
                else if (!s.wifi && s.port && !isAutoPort(s.port))
                    endpoints.push(
                        normalizeEndpoint({
                            family: "near-dap",
                            transportKind: "serial",
                            path: s.port,
                            baudRate: s.baudrate,
                            discoverySource: "manual"
                        })
                    );
            }
            return endpoints;
        },
        listWorkspaceScripts: () => host._availableOpenOcdScripts(),
        async listTargets() {
            const configured = frontendConfiguration(vscode)?.get?.("openocdPath", "openocd") || "openocd";
            const executable = await host._resolveOpenOcdPath(configured);
            return executable ? openocdScripts.discoverTargetConfigs(executable) : [];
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
                detectProbe: async () => ({ candidates: [] })
            });
            return { ...projects, ...result };
        }
    };
}

function createNearDapSamplingFacet({
    host,
    currentSettings,
    isAvailable,
    resolvePort,
    buildConnectionOptions,
    samplingKeepAlive,
    t
}) {
    return {
        workerFactoryId: "near-dap",
        isAvailable,
        retainForWriteConfirmation: () => true,
        limits: () => NEAR_DAP_SAMPLING_LIMITS,
        canKeepSession: ({ session }) => canKeepNearDapSession(currentSettings(), isAvailable(), session),
        async prepareOptions(ctx = {}) {
            await host?._probeCoordinator?.waitForIdleRelease?.();
            ctx.assertActive?.();
            const s = currentSettings();
            const port = s.wifi ? "" : await resolvePort(ctx);
            ctx.assertActive?.();
            const opts = buildConnectionOptions(ctx, port, { includeSessionId: true });
            if (s.wifi && !opts.wifiHost) {
                throw Object.assign(new Error("Configure emberprobe.nearDap.wifiHost first"), {
                    code: "NEARDAP_WIFI_HOST_REQUIRED",
                    i18nKey: "backend.nearDapWifiHostRequired"
                });
            }
            if (!s.wifi && !opts.port) {
                throw Object.assign(new Error("Configure emberprobe.nearDap.port first"), {
                    code: "NEARDAP_PORT_REQUIRED",
                    i18nKey: "backend.nearDapPortRequired"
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
            const idleKeepAlive = !options?.wifi && samplingKeepAlive ? samplingKeepAlive(options) : null;
            return new Ctor(
                {
                    ...options,
                    backendId: "near-dap",
                    workerFactoryId: "near-dap",
                    ...(idleKeepAlive ? { idleKeepAlive } : {})
                },
                handlers
            );
        },
        augmentStatus(status, stats, session) {
            if (session?.options?.backendId !== "near-dap") return;
            status.backend = "near-dap";
            status.activeBackend = { id: "near-dap", label: "Near-DAP", showBadge: true };
            if (status.source !== "dap") status.noWriteHaltRisk = true;
            const metrics = buildNearDapTelemetryMetrics(stats || session?.stats?.(), t);
            if (metrics.length) {
                status.telemetryMetrics = normalizeTelemetryMetrics([
                    ...(Array.isArray(status.telemetryMetrics) ? status.telemetryMetrics : []),
                    ...metrics
                ]);
            }
        }
    };
}

function createNearDapBridgedFacets(host, modules, prepareBridgedConnection, currentSettings, onEndpointStatus) {
    const keepAlive = createFlashKeepAlive(host, currentSettings, modules.clock);
    const observe = (endpoint, opts) => {
        if (endpoint?.status && typeof onEndpointStatus === "function") {
            onEndpointStatus(endpoint.status, resolveNearDapSerialPort(opts));
        }
    };
    const bridged = createBridgedOpenOcdFacets(host, {
        vscode: modules.vscode,
        backendId: "near-dap",
        probeConfig: NEAR_DAP_FLASH_PROBE,
        prepareConnection: prepareBridgedConnection,
        withEndpoint: (prepared, task) =>
            withNearDapFlashEndpoint(
                {
                    ...prepared,
                    transportFactory: prepared?.transportFactory || modules.transportFactory,
                    bridgeFactory: prepared?.bridgeFactory || modules.bridgeFactory
                },
                (endpoint) => {
                    observe(endpoint, prepared);
                    return task(endpoint);
                },
                keepAlive(prepared)
            ),
        openEndpoint: async (options) => {
            const endpoint = await openNearDapOpenOcdEndpoint({
                ...options,
                transportFactory: options?.transportFactory || modules.transportFactory,
                bridgeFactory: options?.bridgeFactory || modules.bridgeFactory
            });
            observe(endpoint, options);
            return endpoint;
        },
        buildAuthorizationIdentity: nearDapFlashAuthorizationIdentity,
        verifyEndpointIdentity: verifyNearDapEndpointIdentity,
        flashPolicy: {
            allowFlashSpeedBoost: true,
            flashSpeedKhz: NEAR_DAP_FLASH_SPEED_KHZ,
            allowHighRtt: true,
            skipWorkAreaBackup: true,
            resetConfig: "none"
        },
        debugPolicy: {
            allowFlashSpeedBoost: true,
            flashSpeedKhz: NEAR_DAP_FLASH_SPEED_KHZ,
            allowHighRtt: true,
            resetConfig: "none"
        },
        rttPolicy: { resetConfig: "none" },
        allocateDebugPorts: modules.allocateDebugPorts,
        OpenOcdDebugController: modules.OpenOcdDebugController,
        ManagedOpenOcdSession: modules.ManagedOpenOcdSession
    });
    return {
        flash: {
            ...bridged.flash,
            withEndpoint(options, task) {
                return withNearDapFlashEndpoint(
                    {
                        ...options,
                        transportFactory: options?.transportFactory || modules.transportFactory,
                        bridgeFactory: options?.bridgeFactory || modules.bridgeFactory
                    },
                    (endpoint) => {
                        observe(endpoint, options);
                        return task(endpoint);
                    }
                );
            }
        },
        debug: bridged.debug,
        rtt: bridged.rtt
    };
}

function createNearDapCommands(actions) {
    return [
        {
            id: "mcu-vscode.nearDapConfigure",
            area: "config",
            failureTitleKey: "notice.nearDapConfigFailed",
            handler: (ctx) => actions.configureConnection(ctx)
        },
        {
            id: "mcu-vscode.nearDapPair",
            area: "config",
            failureTitleKey: "notice.nearDapPairFailed",
            handler: (opts) => actions.managePairing(opts)
        },
        {
            id: "mcu-vscode.nearDapConfigureWifi",
            area: "config",
            failureTitleKey: "notice.nearDapWifiFailed",
            handler: (opts) => actions.configureWifi(opts)
        }
    ];
}

function createNearDapDirectRunner(DirectSession, onSessionStatus, keepAlive = null) {
    return async function withDirectSession(options, task) {
        const sessionOptions = { ...options, isolated: false, skipIdentityCheck: !options.targetCheck };
        const ticket = !options.wifi && keepAlive ? keepAlive(sessionOptions) : null;
        const idleSerial = ticket?.take() || null;
        let session = new DirectSession(sessionOptions);
        let failure;
        let result;
        let completed = false;
        try {
            try {
                await session.start(idleSerial);
            } catch (error) {
                if (!idleSerial || !["NEARDAP_IO", "NEARDAP_BINARY_UNAVAILABLE"].includes(error?.code)) throw error;
                await session.stop({ discardPending: true }).catch(() => {});
                session = new DirectSession(sessionOptions);
                await session.start();
            }
            if (session.statusInfo && typeof onSessionStatus === "function") {
                onSessionStatus(session.statusInfo, resolveNearDapSerialPort(options));
            }
            result = await task(session);
            completed = true;
        } catch (error) {
            failure = error;
        }
        const closed = await session
            .stop({ discardPending: true, ...(completed && ticket ? { park: ticket.park } : {}) })
            .catch(() => false);
        if (closed === false) {
            throw Object.assign(new Error("Near-DAP connection has not closed", { cause: failure }), {
                code: "PROBE_EXIT_UNCONFIRMED"
            });
        }
        if (failure) throw failure;
        return result;
    };
}

function createAttachmentProber({ host, probePort, listCandidates, checkSerialAvailable, currentSettings, registry }) {
    const activeAttachmentProbes = new Set();
    return async function probeNewAttachments(attachments, seenAttachments) {
        if (!probePort || !checkSerialAvailable()) return;
        const needsCandidateCheck = attachments.some((att) => !att.vid && !att.pid && !att.name);
        let candidateByPort = null;
        if (needsCandidateCheck) {
            const list = (await listCandidates().catch(() => [])) || [];
            candidateByPort = new Map(list.map((c) => [canonicalPortKey(c.port), c]));
        }
        const s = currentSettings();
        const tasks = [];
        for (const att of attachments) {
            const portKey = canonicalPortKey(att.port);
            if (!portKey || !seenAttachments.has(att.attachmentKey) || activeAttachmentProbes.has(att.attachmentKey))
                continue;
            const meta = att.vid || att.pid || att.name ? att : candidateByPort?.get(portKey);
            const selected = !isAutoPort(s.port) && canonicalPortKey(s.port) === portKey;
            if (!selected && !isDedicatedNearDapCandidate(meta || {})) continue;
            if (
                host._probeCoordinator?.anyActive?.() ||
                (host._backendRouter && host._backendRouter.activeBackend?.()?.id !== "near-dap")
            )
                return;
            activeAttachmentProbes.add(att.attachmentKey);
            tasks.push(
                Promise.resolve(
                    probePort(att.port, {
                        highBaudrate: s.baudrate,
                        waitForWifi: false,
                        waitForSle: att.port.startsWith("/")
                    })
                )
                    .then((probed) => {
                        if (!probed?.ok || !seenAttachments.has(att.attachmentKey)) return false;
                        const device = formatNearDapDevice(probed, { ...meta, ...att });
                        recordNearDapPortCache(att.port, device, att.attachmentKey || "");
                        registry.recordBoard(device);
                        return true;
                    })
                    .catch(() => false)
                    .finally(() => activeAttachmentProbes.delete(att.attachmentKey))
            );
        }
        if (tasks.length) {
            const hits = await Promise.all(tasks);
            if (hits.some(Boolean)) host._connectedProbes?.refresh?.().catch?.(() => {});
        }
    };
}

/**
 * Hardware backend adapter for E528H-WS63 Near-DAP wireless SLE, high-speed USB wired, and Wi-Fi TCP probes.
 * Registered as a `workspace-selected` primary backend providing autonomous onboard streaming (up to 48 slots),
 * direct SWD chip info / target control / fault reads, and OpenOCD-over-TCP-bridge Flash, Debug, and RTT.
 *
 * @param {any} host
 * @param {{
 *   vscode: any,
 *   isSerialAvailable?: () => boolean,
 *   discoverProbes?: Function,
 *   discoverWifiProbes?: Function,
 *   probePort?: Function,
 *   listCandidates?: Function,
 *   passiveWifiListenerFactory?: Function,
 *   SessionClass?: any,
 *   transportFactory?: Function,
 *   bridgeFactory?: Function,
 *   allocateDebugPorts?: Function,
 *   OpenOcdDebugController?: any,
 *   ManagedOpenOcdSession?: any,
 *   control?: Record<string, any>,
 *   clock?: any
 * }} modules
 */
function createNearDapBackend(host, modules) {
    const { vscode } = modules;
    const checkSerialAvailable = modules.isSerialAvailable || isSerialTransportAvailable;
    const discoverProbes = modules.discoverProbes || discoverNearDapProbes;
    const discoverWifiProbes = modules.discoverWifiProbes || discoverNearDapWifiProbes;
    const probePort = modules.probePort || (modules.discoverProbes ? null : probeNearDapPort);
    const listCandidates = modules.listCandidates || listCandidateSerialPorts;
    const clock = modules.clock || SYSTEM_CLOCK;
    const t = (key, params) => (typeof host?._t === "function" ? host._t(key, params) : key);

    let resolvedAutoPort = "";
    const registry = createDeviceRegistry();
    const { cache, recordWifiTelemetry, replaceWifi, forgetWifi, clearCache, updateSerial } = registry;
    const observeLiveStatus = (status, serialPort) => {
        if (!status) return;
        registry.observeSession(status, serialPort);
        if (serialPort) {
            const updated = registry.find(false, serialPort)?.board;
            if (updated) recordNearDapPortCache(serialPort, updated);
        }
        host._connectedProbes?.refresh?.().catch?.(() => {});
    };
    const directKeepAlive = createDirectKeepAlive(host, () => currentSettings(), clock);
    const samplingKeepAlive = createSamplingKeepAlive(host, () => currentSettings(), clock);
    const withDirectSession = createNearDapDirectRunner(
        modules.SessionClass || NearDapSamplingSession,
        observeLiveStatus,
        directKeepAlive
    );
    // Legacy/manual selections have no persisted MAC. Keep their first observed
    // identity across cache expiry, until an explicit selection replaces it.
    const observedIdentity = new Map();
    const currentSettings = () => {
        const s = readNearDapSettings(frontendConfiguration(vscode), host._context?.workspaceState);
        const address = s.wifi ? s.wifiTarget?.canonical : s.port;
        if (address && !isAutoPort(address)) {
            const key = s.wifi ? "tcp:" + address : "usb:" + canonicalPortKey(address);
            const observed = registry.find(s.wifi, address)?.mac;
            s.expectedLocalMac = s.expectedLocalMac || observedIdentity.get(key) || boardMac(observed);
            if (s.expectedLocalMac) observedIdentity.set(key, s.expectedLocalMac);
        }
        return s;
    };
    const isAvailable = () => {
        const s = currentSettings();
        return s.wifi ? Boolean(s.wifiTarget) : Boolean(s.port) && checkSerialAvailable();
    };

    const passiveListenerFactory =
        modules.passiveWifiListenerFactory || (!modules.discoverWifiProbes ? createPassiveWifiAnnounceListener : null);
    const passiveListener = passiveListenerFactory
        ? passiveListenerFactory({
              onProbe(probe) {
                  recordWifiTelemetry(probe);
                  host._connectedProbes?.refresh?.().catch?.(() => {});
              }
          })
        : null;
    if (passiveListener && Array.isArray(host?._context?.subscriptions)) {
        host._context.subscriptions.push({ dispose: () => passiveListener.close() });
    }

    const probeNewAttachments = createAttachmentProber({
        host,
        probePort,
        listCandidates,
        checkSerialAvailable,
        currentSettings,
        registry
    });

    async function scanActiveBoards({ force = false, includeWifi = false, probeGeneric = true } = {}) {
        const s = currentSettings();
        if (force) {
            host._probeCoordinator?.releaseIdle?.();
            await host._probeCoordinator?.waitForIdleRelease?.();
        }
        const generation = ++cache.scanGeneration;
        let serial = [];
        if (checkSerialAvailable()) {
            const extraPorts = s.port && !isAutoPort(s.port) ? [s.port] : [];
            serial =
                (await discoverProbes({ force, highBaudrate: s.baudrate, extraPorts, probeGeneric }).catch(() => [])) ||
                [];
            if (generation !== cache.scanGeneration) return registry.serialBoards();
            updateSerial(serial);
            serial = registry.serialBoards();
            if (isAutoPort(s.port)) resolvedAutoPort = serial.length === 1 ? serial[0].port : "";
        }
        if (includeWifi) {
            const wifi =
                (await discoverWifiProbes({
                    timeoutMs: 700,
                    hintHosts: registry.getWifiHintHosts(s.wifiTarget?.canonical),
                    clock
                }).catch(() => [])) || [];
            if (generation !== cache.scanGeneration) return registry.serialBoards();
            replaceWifi(wifi);
        }
        return serial;
    }

    const actions = new NearDapActions(host, {
        vscode,
        control: modules.control,
        recordBoard: registry.recordBoard,
        scanSerialBoards: (opts) => scanActiveBoards({ force: opts?.force === true }),
        discoverWifiProbes: (opts) =>
            discoverWifiProbes({
                timeoutMs: opts?.timeoutMs || 700,
                hintHosts: registry.getWifiHintHosts(currentSettings().wifiTarget?.canonical),
                clock
            }),
        recordWifiTelemetry,
        forgetWifi,
        clearCache
    });

    async function resolvePort(ctx = {}) {
        const s = currentSettings();
        if (s.wifi || !s.port) return "";
        if (!isAutoPort(s.port)) return s.port;
        const found = await scanActiveBoards({ force: ctx.force === true });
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

    const buildConnectionOptions = (ctx = {}, resolvedPort = "", opts = {}) => {
        const s = currentSettings();
        const routes = registry.resolve(s);
        const route = routes.find((d) => d.requested);
        if (!route && routes.some((d) => d.changed)) throw actions.changedError();
        if (route?.changed) throw actions.changedError();
        if (route?.mode === "idle") {
            throw Object.assign(new Error(t("neardap.idleReason")), {
                code: "NEARDAP_BOARD_IDLE",
                i18nKey: "neardap.idleReason"
            });
        }
        if (s.wireless && route && (route.mode !== "sle" || route.peerWifi)) {
            const i18nKey = route.peerWifi ? "neardap.peerWifi" : "neardap.sleModeRequired";
            throw Object.assign(new Error(t(i18nKey)), { code: "NEARDAP_SLE_LINK", i18nKey });
        }
        if (route?.mac) s.expectedLocalMac = route.mac;
        return buildNearDapConnectionOptions(host, s, ctx, resolvedPort, resolvedAutoPort, opts);
    };

    async function prepareConnection(request = {}) {
        await host?._probeCoordinator?.waitForIdleRelease?.();
        const s = currentSettings();
        if (s.wifi) {
            const opts = buildConnectionOptions(request, "", { includeSessionId: false });
            if (!opts.wifiHost) {
                throw Object.assign(new Error("Configure emberprobe.nearDap.wifiHost first"), {
                    code: "NEARDAP_WIFI_HOST_REQUIRED",
                    i18nKey: "backend.nearDapWifiHostRequired"
                });
            }
            return opts;
        }
        const port = await resolvePort(request);
        const opts = buildConnectionOptions(request, port, { includeSessionId: false });
        if (!opts.port) {
            throw Object.assign(new Error("Configure emberprobe.nearDap.port first"), {
                code: "NEARDAP_PORT_REQUIRED",
                i18nKey: "backend.nearDapPortRequired"
            });
        }
        return opts;
    }

    async function prepareBridgedConnection(request = {}) {
        const prepared = await prepareConnection(request);
        const { port: serialPort, ...rest } = prepared;
        return {
            ...rest,
            serialPort: serialPort || "",
            ...(modules.transportFactory ? { transportFactory: modules.transportFactory } : {}),
            ...(modules.bridgeFactory ? { bridgeFactory: modules.bridgeFactory } : {})
        };
    }

    const ensureDirectOptions = async (options) => {
        await host?._probeCoordinator?.waitForIdleRelease?.();
        return resolveNearDapSerialPort(options) || options?.wifiHost ? options : prepareConnection(options);
    };

    const bridgedFacets = createNearDapBridgedFacets(
        host,
        modules,
        prepareBridgedConnection,
        currentSettings,
        observeLiveStatus
    );
    const discoveryFacet = createNearDapDiscoveryFacet({
        host,
        vscode,
        currentSettings,
        prepareConnection,
        scanActiveBoards,
        discoverWifiProbes,
        probeNewAttachments,
        registry,
        replaceWifi,
        actions,
        cache,
        clock,
        t
    });
    const samplingFacet = createNearDapSamplingFacet({
        host,
        currentSettings,
        isAvailable,
        resolvePort,
        buildConnectionOptions,
        samplingKeepAlive,
        t
    });

    return {
        id: "near-dap",
        displayName: "Near-DAP",
        descriptionKey: "backend.specificProbesOnly",
        autoDetectDescriptionKey: "sb.autoDetectDesc",
        activationMode: "workspace-selected",
        probeSpecific: true,
        priority: 95,
        transportKinds: ["serial", "tcp"],
        usesOpenOcdEnvironment: true,
        usesLegacyHealthChannel: true,
        hideDebuggerRow: true,
        settingKeys: NEAR_DAP_SETTING_KEYS,
        exclusivity: { holdsPhysicalProbe: true, persistentHold: false, incompatibleWithActive: [] },
        commands: createNearDapCommands(actions),
        configFields() {
            const state = host._context?.workspaceState;
            return [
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
        handleHealthAction: (action) => host._handleOpenOcdAction(action),
        normalizeSetting: normalizeNearDapSetting,
        validateSettings: validateNearDapSettings,
        resolveCapabilities: () => resolveNearDapCapabilities(currentSettings(), isAvailable()),
        connectionIdentity: (options = {}) => resolveNearDapConnectionIdentity(currentSettings(), options),
        isConnectionCurrent: (session) => isNearDapSessionCurrent(currentSettings(), session),
        assertSessionCurrent(session) {
            if (!session) throw backendError("PROBE_SESSION_MISSING", "No active Near-DAP session");
            if (!isNearDapSessionCurrent(currentSettings(), session)) {
                throw backendError(
                    "PROBE_CONFIGURATION_CHANGED",
                    "Near-DAP connection settings changed; reconnect before continuing"
                );
            }
        },
        facets: {
            discovery: discoveryFacet,
            ...bridgedFacets,
            sampling: samplingFacet,
            ...createNearDapDirectFacets({ host, ensureDirectOptions, withDirectSession })
        }
    };
}

function createNearDapDirectFacets({ host, ensureDirectOptions, withDirectSession }) {
    return {
        chipInfo: {
            async read(options) {
                return withDirectSession(await ensureDirectOptions(options), (session) => session.readChipInfo());
            },
            async control(options, action) {
                return withDirectSession(await ensureDirectOptions(options), (session) =>
                    session.controlTarget(action)
                );
            },
            /**
             * @param {any} options
             * @param {string} action
             * @param {{ onTransition?: (result: any) => void, assertCurrent?: () => void }} [hooks]
             */
            async controlAndRead(options, action, { onTransition, assertCurrent } = {}) {
                return withDirectSession(await ensureDirectOptions(options), async (session) => {
                    const result = await session.controlTarget(action);
                    onTransition?.(result);
                    assertCurrent?.();
                    return session.readChipInfo();
                });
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
    };
}

module.exports = {
    createNearDapBackend,
    readNearDapSettings,
    normalizeNearDapSetting,
    validateNearDapSettings,
    NEAR_DAP_SETTING_KEYS
};
