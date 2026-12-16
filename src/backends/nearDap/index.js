"use strict";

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
const { detectWorkspace } = require("../../autoDetect");
const openocdScripts = require("../../openocdScripts");
const {
    isSerialTransportAvailable,
    normalizeSerialPortName,
    validateNearDapSerialPort
} = require("../../nearDapSerial");
const {
    canonicalPortKey,
    discoverNearDapProbes,
    discoverNearDapWifiProbes,
    nearDapDeviceId,
    portFromNearDapDeviceId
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
const { NearDapActions } = require("./actions");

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

const ALLOWED_BAUDRATES = new Set([115200, 460800, 921600, 1500000, 2000000]);
const WIFI_DETECT_CACHE_TTL_MS = 10000;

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
        validateNearDapSerialPort(settings["nearDap.port"]);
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
    if (typeof link.rssi === "number" && Number.isFinite(link.rssi) && link.rssi !== 0) {
        const level = classifyRssiLevel(link.rssi);
        metrics.push({
            id: "neardap-rssi",
            label: t(`neardap.rssi.${level}`),
            value: `${link.rssi} dBm`,
            severity: level === "weak" ? "warning" : "info"
        });
    }
    return metrics;
}

function buildPassiveCards({ s, activeBackendId, liveLink, cache, t }) {
    const isActive = activeBackendId === "near-dap";
    const configured = s.wifi ? Boolean(s.wifiTarget) : Boolean(s.port);
    const hasCache = cache.serialBoards.length > 0 || cache.wifiTelemetry.size > 0;
    if (!isActive && !configured && !hasCache) return [];

    const cards = [];
    const seenIds = new Set();
    const configureAction = (payload) => ({
        id: "configure",
        labelKey: "neardap.quickConfig",
        titleKey: "neardap.quickConfigTitle",
        disabledWhenBusy: true,
        requiresEditableConnection: true,
        payload
    });
    const scanAction = {
        id: "scan",
        labelKey: "neardap.scanAction",
        titleKey: "neardap.scanActionTitle",
        disabledWhenBusy: true,
        requiresEditableConnection: true
    };

    const pushCard = (card) => {
        if (!card?.id || seenIds.has(card.id)) return;
        seenIds.add(card.id);
        cards.push(card);
    };

    // 1. Cached USB serial boards
    for (const board of cache.serialBoards) {
        const id = nearDapDeviceId(board.port);
        const mode = s.mode === "wired" ? "wired" : "sle";
        const matchesPort = !s.wifi && canonicalPortKey(s.port) === canonicalPortKey(board.port);
        const selected = isActive && matchesPort;
        const rssi = selected && typeof liveLink?.rssi === "number" ? liveLink.rssi : board.rssi;
        const rssiText =
            typeof rssi === "number" && Number.isFinite(rssi) && rssi !== 0
                ? t("neardap.cardTooltipRssiDbm", { level: t(`neardap.rssi.${classifyRssiLevel(rssi)}`), rssi })
                : "";
        const modeLabel = t(`neardap.modeShort.${mode}`);
        const detail = [
            modeLabel,
            board.port,
            mode === "sle" && (board.pinnedMac || board.peerMac) ? t("neardap.paired") : "",
            typeof rssi === "number" && rssi !== 0 ? `${rssi} dBm` : ""
        ]
            .filter(Boolean)
            .join(" · ");
        const tooltip = [
            t("neardap.cardTooltipMode", { mode: t(`neardap.mode.${mode}`) }),
            t("neardap.cardTooltipPort", { port: board.port }),
            rssiText,
            board.fwVersion ? t("neardap.cardTooltipFirmware", { version: board.fwVersion }) : "",
            board.localMac ? t("neardap.cardTooltipMac", { mac: board.localMac }) : "",
            board.pinnedMac ? t("neardap.cardTooltipPinned", { mac: board.pinnedMac }) : "",
            board.peerMac ? t("neardap.cardTooltipPeer", { mac: board.peerMac }) : "",
            t("neardap.cardTooltipHint")
        ]
            .filter(Boolean)
            .join("\n");
        pushCard({
            id,
            backendId: "near-dap",
            icon: mode === "wired" ? "usb" : "wireless",
            title: "Near-DAP",
            detail,
            tooltip,
            serial: board.localMac || board.port,
            selected,
            selectable: true,
            cardActions: [
                configureAction({ deviceId: id, port: board.port, transportKind: "serial" }),
                ...(isActive ? [scanAction] : [])
            ]
        });
    }

    // 2. Configured serial port not present in cache (including `auto`)
    if (!s.wifi && s.port) {
        const id = nearDapDeviceId(s.port);
        if (!seenIds.has(id)) {
            const portLabel = isAutoPort(s.port) ? t("neardap.portAutoShort") : s.port;
            const selected = isActive;
            const rssi = selected && typeof liveLink?.rssi === "number" ? liveLink.rssi : null;
            pushCard({
                id,
                backendId: "near-dap",
                icon: s.mode === "wired" ? "usb" : "wireless",
                title: "Near-DAP",
                detail: [
                    t(`neardap.modeShort.${s.mode}`),
                    portLabel,
                    typeof rssi === "number" && rssi !== 0 ? `${rssi} dBm` : ""
                ]
                    .filter(Boolean)
                    .join(" · "),
                tooltip: [
                    t("neardap.cardTooltipMode", { mode: t(`neardap.mode.${s.mode}`) }),
                    t("neardap.cardTooltipPort", { port: portLabel }),
                    t("neardap.cardTooltipHint")
                ].join("\n"),
                serial: s.port,
                selected,
                selectable: true,
                cardActions: [
                    configureAction({ deviceId: id, port: isAutoPort(s.port) ? "" : s.port, transportKind: "serial" }),
                    ...(isActive ? [scanAction] : [])
                ]
            });
        }
    }

    // 3. Configured or cached Wi-Fi endpoints
    const wifiEntries = new Map();
    for (const [endpoint, info] of cache.wifiTelemetry) wifiEntries.set(endpoint, info);
    if (s.wifiTarget && !wifiEntries.has(s.wifiTarget.canonical)) {
        wifiEntries.set(s.wifiTarget.canonical, {
            endpoint: s.wifiTarget.canonical,
            address: s.wifiTarget.address,
            mac: "",
            rssi: null
        });
    }
    for (const [endpoint, info] of wifiEntries) {
        const id = `neardap:wifi:${endpoint}`;
        const selected = isActive && s.wifi && s.wifiTarget?.canonical === endpoint;
        const rssi = selected && typeof liveLink?.rssi === "number" ? liveLink.rssi : info.rssi;
        const address = info.address || endpoint;
        pushCard({
            id,
            backendId: "near-dap",
            icon: "wifi",
            title: "Near-DAP",
            detail: [
                t("neardap.modeShort.wifi"),
                address,
                typeof rssi === "number" && Number.isFinite(rssi) && rssi !== 0 ? `${rssi} dBm` : ""
            ]
                .filter(Boolean)
                .join(" · "),
            tooltip: [
                t("neardap.cardTooltipMode", { mode: t("neardap.mode.wifi") }),
                t("neardap.cardTooltipWifi", { endpoint }),
                info.mac ? t("neardap.cardTooltipMac", { mac: info.mac }) : "",
                t("neardap.cardTooltipHint")
            ]
                .filter(Boolean)
                .join("\n"),
            serial: info.mac || endpoint,
            selected,
            selectable: true,
            cardActions: [configureAction({ deviceId: id, transportKind: "tcp" }), ...(isActive ? [scanAction] : [])]
        });
    }

    // 4. Active Near-DAP with no configured or cached endpoints yet: render setup/scan entry card
    if (isActive && !cards.length) {
        pushCard({
            id: "neardap:setup",
            backendId: "near-dap",
            icon: "wireless",
            title: "Near-DAP",
            detail: t(s.wifi ? "backend.nearDapWifiHostRequired" : "backend.nearDapPortRequired"),
            tooltip: t("neardap.quickConfigTitle"),
            selected: false,
            selectable: false,
            cardActions: [configureAction({}), scanAction]
        });
    }

    return cards;
}

function verifyNearDapEndpointIdentity(endpoint, plan, prepared) {
    const expectedEndpoint = logicalNearDapEndpoint(prepared || plan);
    if (expectedEndpoint && endpoint?.endpoint !== expectedEndpoint) return false;
    const expectedPeer = String(prepared?.peer || "").trim();
    if (expectedPeer && expectedPeer !== "ANY" && endpoint?.status?.peerMac) {
        if (String(endpoint.status.peerMac).toUpperCase() !== expectedPeer.toUpperCase()) return false;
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
    recordWifiTelemetry,
    actions,
    cache,
    clock,
    t
}) {
    const nowMs = () => clock.monotonicMs?.() ?? clock.now();
    return {
        supportedFamilies: [],
        prepareConnection,
        async detectConnectedHardware(context = {}) {
            if (host._sampling?.session?.options?.backendId === "near-dap") return true;
            if (host._probeCoordinator?.anyActive?.()) {
                return cache.serialBoards.length > 0 || cache.wifiTelemetry.size > 0;
            }
            const timeoutMs =
                Number.isFinite(context.timeoutMs) && context.timeoutMs > 0 ? Number(context.timeoutMs) : 400;
            const serialTask = scanActiveBoards({ force: false, includeWifi: false })
                .then((boards) => Array.isArray(boards) && boards.length > 0)
                .catch(() => false);
            const wifiTask = (() => {
                if (cache.wifiDetectExpiresAt > nowMs()) return Promise.resolve(cache.wifiDetectFound === true);
                return discoverWifiProbes({ timeoutMs: Math.min(350, timeoutMs), clock })
                    .then((found) => {
                        const list = Array.isArray(found) ? found : [];
                        for (const entry of list) recordWifiTelemetry(entry);
                        cache.wifiDetectFound = list.length > 0;
                        cache.wifiDetectExpiresAt = nowMs() + WIFI_DETECT_CACHE_TTL_MS;
                        return cache.wifiDetectFound;
                    })
                    .catch(() => false);
            })();
            const [hasSerial, hasWifi] = await Promise.all([serialTask, wifiTask]);
            return hasSerial || hasWifi;
        },
        /** @param {{ activeBackendId?: string }} [context] */
        async listPassiveProbes(context = {}) {
            const { activeBackendId } = context;
            const s = currentSettings();
            const liveLink =
                host._sampling?.session?.options?.backendId === "near-dap"
                    ? host._sampling.session.stats?.()?.nearDapLink || null
                    : null;
            const cards = buildPassiveCards({ s, activeBackendId, liveLink, cache, t });
            if (activeBackendId === "near-dap") {
                return { available: true, devices: [], cards };
            }
            return cards;
        },
        async selectProbe(device) {
            const config = vscode.workspace.getConfiguration("emberprobe");
            const targetScope = vscode.ConfigurationTarget?.Workspace ?? 2;
            const id = String(device?.id || "");
            if (id.startsWith("neardap:wifi:")) {
                const endpoint = id.slice("neardap:wifi:".length);
                const parsed = parseNearDapWifiHost(endpoint);
                await config.update("backend", "near-dap", targetScope);
                await config.update("nearDap.wifiHost", parsed.canonical, targetScope);
                await config.update("nearDap.mode", "wifi", targetScope);
            } else {
                const port = portFromNearDapDeviceId(id);
                if (!port) {
                    throw backendError("PROBE_SELECTION_INVALID", "Invalid Near-DAP device identifier");
                }
                const s = currentSettings();
                const nextMode = s.mode === "wired" ? "wired" : "sle";
                await config.update("backend", "near-dap", targetScope);
                await config.update("nearDap.mode", nextMode, targetScope);
                await config.update("nearDap.port", port, targetScope);
            }
            host.connectionConfigurationChanged?.();
            await host.updateView?.();
        },
        async handleCardAction({ actionId, action }) {
            if (actionId === "configure") {
                return actions.configureConnection(action?.payload || {});
            }
            if (actionId === "scan") {
                await scanActiveBoards({ force: true, includeWifi: true });
                await host._connectedProbes?.refresh?.();
                return true;
            }
            throw backendError("PROBE_ACTION_UNSUPPORTED", `Unsupported Near-DAP card action: ${actionId}`);
        },
        async scanTargets({ withLease }) {
            return withLease(async () => {
                await scanActiveBoards({ force: true, includeWifi: true });
                return {
                    target: host._context?.workspaceState?.get(CACHE_KEYS.mcuCore) || "",
                    readings: []
                };
            });
        },
        async discoverEndpoints() {
            const s = currentSettings();
            const endpoints = [];
            if (s.wifi && s.wifiTarget) {
                endpoints.push(
                    normalizeEndpoint({
                        transportKind: "tcp",
                        host: s.wifiTarget.host,
                        port: s.wifiTarget.port,
                        discoverySource: "manual",
                        family: "near-dap",
                        label: `Near-DAP (Wi-Fi ${s.wifiTarget.canonical})`
                    })
                );
            } else if (!s.wifi && s.port && !isAutoPort(s.port)) {
                endpoints.push(
                    normalizeEndpoint({
                        transportKind: "serial",
                        path: s.port,
                        baudRate: s.baudrate,
                        discoverySource: "serial",
                        family: "near-dap",
                        label: `Near-DAP (${s.port} · ${s.mode.toUpperCase()})`
                    })
                );
            }
            for (const board of cache.serialBoards) {
                if (!board.port || (!s.wifi && canonicalPortKey(board.port) === canonicalPortKey(s.port))) continue;
                endpoints.push(
                    normalizeEndpoint({
                        transportKind: "serial",
                        path: board.port,
                        baudRate: s.baudrate,
                        discoverySource: "serial",
                        serial: board.localMac || undefined,
                        family: "near-dap",
                        label: board.name || `Near-DAP (${board.port})`
                    })
                );
            }
            return endpoints;
        },
        listWorkspaceScripts: () => host._availableOpenOcdScripts(),
        async listTargets() {
            const configured =
                vscode?.workspace?.getConfiguration?.("emberprobe")?.get?.("openocdPath", "openocd") || "openocd";
            const executable = await host._resolveOpenOcdPath(configured);
            return executable ? openocdScripts.discoverTargetConfigs(executable) : [];
        },
        async discoverProject() {
            const [projects, scripts] = await Promise.all([
                host._cubemxConfiguration.projectChoices(),
                host._availableOpenOcdScripts(false)
            ]);
            const result = await detectWorkspace(vscode, {
                ioc: projects.iocPath,
                mcu: host._context.workspaceState.get(CACHE_KEYS.mcuCore) || "",
                targets: scripts.targets,
                interfaces: scripts.interfaces,
                detectProbe: async () => ({ candidates: [] })
            });
            return { ...projects, ...result };
        }
    };
}

function createNearDapSamplingFacet({ currentSettings, isAvailable, resolvePort, buildConnectionOptions, t }) {
    return {
        workerFactoryId: "near-dap",
        isAvailable,
        retainForWriteConfirmation: () => true,
        limits: () => NEAR_DAP_SAMPLING_LIMITS,
        canKeepSession: ({ session }) => canKeepNearDapSession(currentSettings(), isAvailable(), session),
        async prepareOptions(ctx = {}) {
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
            return new Ctor({ ...options, backendId: "near-dap", workerFactoryId: "near-dap" }, handlers);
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

function createNearDapBridgedFacets(host, modules, prepareBridgedConnection) {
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
                task
            ),
        openEndpoint: (options) =>
            openNearDapOpenOcdEndpoint({
                ...options,
                transportFactory: options?.transportFactory || modules.transportFactory,
                bridgeFactory: options?.bridgeFactory || modules.bridgeFactory
            }),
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
                    task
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
        },
        {
            id: "mcu-vscode.nearDapStopWifi",
            area: "config",
            failureTitleKey: "notice.nearDapWifiFailed",
            handler: (opts) => actions.stopWifi(opts)
        }
    ];
}

function createNearDapDirectRunner(DirectSession) {
    return async function withDirectSession(options, task) {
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
    const clock = modules.clock || SYSTEM_CLOCK;
    const nowMs = () => clock.monotonicMs?.() ?? clock.now();
    const withDirectSession = createNearDapDirectRunner(modules.SessionClass || NearDapSamplingSession);
    const t = (key, params) => (typeof host?._t === "function" ? host._t(key, params) : key);

    let resolvedAutoPort = "";
    const cache = { serialBoards: [], wifiTelemetry: new Map(), wifiDetectFound: false, wifiDetectExpiresAt: 0 };
    const currentSettings = () => readNearDapSettings(vscode?.workspace?.getConfiguration?.("emberprobe"));
    const isAvailable = () => {
        const s = currentSettings();
        return s.wifi ? Boolean(s.wifiTarget) : Boolean(s.port) && checkSerialAvailable();
    };

    function recordWifiTelemetry(probe) {
        if (!probe || !probe.endpoint) return;
        let parsed = null;
        try {
            parsed = parseNearDapWifiHost(probe.endpoint);
        } catch {
            parsed = null;
        }
        const key = parsed?.canonical || String(probe.endpoint);
        const existing = cache.wifiTelemetry.get(key) || {};
        cache.wifiTelemetry.set(key, {
            ...existing,
            endpoint: key,
            address: parsed?.address || probe.address || key,
            mac: probe.mac || existing.mac || "",
            rssi: typeof probe.rssi === "number" ? probe.rssi : (existing.rssi ?? null),
            channel: probe.channel ?? existing.channel ?? null
        });
    }

    async function scanActiveBoards({ force = false, includeWifi = false } = {}) {
        const s = currentSettings();
        let serial = [];
        if (checkSerialAvailable()) {
            const extraPorts = s.port && !isAutoPort(s.port) ? [s.port] : [];
            serial = (await discoverProbes({ force, highBaudrate: s.baudrate, extraPorts }).catch(() => [])) || [];
            cache.serialBoards = serial.filter((item) => item?.port).map((item) => ({ ...item }));
            if (serial.length === 1 && isAutoPort(s.port)) resolvedAutoPort = serial[0].port;
        }
        if (includeWifi) {
            const wifi = (await discoverWifiProbes({ timeoutMs: 800, clock }).catch(() => [])) || [];
            for (const entry of wifi) recordWifiTelemetry(entry);
            cache.wifiDetectFound = wifi.length > 0;
            cache.wifiDetectExpiresAt = nowMs() + WIFI_DETECT_CACHE_TTL_MS;
        }
        return serial;
    }

    const actions = new NearDapActions(host, {
        vscode,
        control: modules.control,
        scanSerialBoards: (opts) => scanActiveBoards({ force: opts?.force === true }),
        recordWifiTelemetry,
        clearCache: () => {
            cache.serialBoards = [];
            cache.wifiTelemetry.clear();
            cache.wifiDetectFound = false;
            cache.wifiDetectExpiresAt = 0;
        }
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

    const buildConnectionOptions = (ctx = {}, resolvedPort = "", opts = {}) =>
        buildNearDapConnectionOptions(host, currentSettings(), ctx, resolvedPort, resolvedAutoPort, opts);

    async function prepareConnection(request = {}) {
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

    const ensureDirectOptions = async (options) =>
        resolveNearDapSerialPort(options) || options?.wifiHost ? options : prepareConnection(options);

    const bridgedFacets = createNearDapBridgedFacets(host, modules, prepareBridgedConnection);
    const discoveryFacet = createNearDapDiscoveryFacet({
        host,
        vscode,
        currentSettings,
        prepareConnection,
        scanActiveBoards,
        discoverWifiProbes,
        recordWifiTelemetry,
        actions,
        cache,
        clock,
        t
    });
    const samplingFacet = createNearDapSamplingFacet({
        currentSettings,
        isAvailable,
        resolvePort,
        buildConnectionOptions,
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

module.exports = {
    createNearDapBackend,
    readNearDapSettings,
    normalizeNearDapSetting,
    validateNearDapSettings,
    NEAR_DAP_SETTING_KEYS
};
