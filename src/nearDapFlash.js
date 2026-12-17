"use strict";

const { normalizeAdapterSpeed } = require("./hardware/probeConnection");
const { DEFAULT_WIFI_PORT, FW_FEAT_SLE_RX_DMA_ACTIVE } = require("./nearDapProtocol");
const { NearDapTransport, nearDapError } = require("./nearDapTransport");
const { NearDapTcpBridge } = require("./nearDapTcpBridge");

const NEAR_DAP_FLASH_PROBE = "cmsis-dap-tcp.cfg";
const NEAR_DAP_FLASH_SPEED_KHZ = 8000;
// 4.00 ms (0x20) SLE connection interval avoids the 8 MHz Fast SWD DAP_TransferBlock RAM-write failures seen at
// 1.50 ms (0x0c) and 2.00 ms (0x10), keeping boosted flashing single-pass without triggering speed_fallback.
const NEAR_DAP_FLASH_SLE_INTERVAL = 0x20;
// Only a confirmed DMA relay can use the shorter OpenOCD round trip.
const NEAR_DAP_DMA_FLASH_INTERVAL = 0x0c;
// Long-lived Debug/RTT sessions use a gentler 2.50 ms DMA interval (and stay at 4.00 ms on weak RSSI).
const NEAR_DAP_DEBUG_DMA_SLE_INTERVAL = 0x14;
const NEAR_DAP_STRONG_RSSI_DBM = -75;
const NEAR_DAP_MAX_SLE_INTERVAL = 0x0c80;
// Upstream OpenOCD's cmsis_dap_tcp.c checks CRT `errno == EAGAIN` instead of `WSAGetLastError() == WSAEWOULDBLOCK`
// on Windows, causing cmsis_dap_flush_read() to execute all 64 startup drain loops at max(10ms, min_timeout) each.
// Real CMSIS-DAP commands already use LIBUSB_TIMEOUT_MS (6000 ms), so min_timeout=1 on Windows cuts the startup
// drain from 16-32 s down to ~0.7 s without shortening any normal transfer timeout.
const NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS = 1;
const NEAR_DAP_TCP_MIN_TIMEOUT_MS = Object.freeze({
    wired: 250,
    sle: 400,
    wifi: 500
});

function resolveNearDapFlashMode(options = {}) {
    if (options.nearDapMode === "wifi" || options.mode === "wifi" || options.wifi === true) return "wifi";
    if (options.nearDapMode === "wired" || options.mode === "wired" || options.wireless === false) return "wired";
    return "sle";
}

function resolveNearDapSerialPort(options = {}) {
    if (typeof options.serialPort === "string" && options.serialPort.trim()) return options.serialPort.trim();
    if (typeof options.port === "string" && options.port.trim()) return options.port.trim();
    return "";
}

function tcpMinTimeoutMsFor(mode, platform = process.platform) {
    if (platform === "win32") return NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS;
    return NEAR_DAP_TCP_MIN_TIMEOUT_MS[mode] || NEAR_DAP_TCP_MIN_TIMEOUT_MS.sle;
}

function flashSleIntervalFor(options = {}) {
    if (resolveNearDapFlashMode(options) !== "sle") return 0;
    const configured = Number(options.sleInterval);
    if (Number.isInteger(configured) && configured >= 2) {
        return Math.min(NEAR_DAP_MAX_SLE_INTERVAL, Math.max(configured, NEAR_DAP_FLASH_SLE_INTERVAL));
    }
    return NEAR_DAP_FLASH_SLE_INTERVAL;
}

function isWeakSleRssi(rssi) {
    return typeof rssi === "number" && rssi < 0 && rssi < NEAR_DAP_STRONG_RSSI_DBM;
}

function dmaFlashIntervalFor(options) {
    if (resolveNearDapFlashMode(options) !== "sle") return 0;
    const slots = Number(options.sleInterval);
    if (!Number.isInteger(slots) || slots === NEAR_DAP_FLASH_SLE_INTERVAL) return NEAR_DAP_DMA_FLASH_INTERVAL;
    return Math.min(NEAR_DAP_MAX_SLE_INTERVAL, Math.max(slots, NEAR_DAP_DMA_FLASH_INTERVAL));
}

function dmaDebugIntervalFor(options) {
    if (resolveNearDapFlashMode(options) !== "sle") return 0;
    const slots = Number(options.sleInterval);
    if (!Number.isInteger(slots) || slots === NEAR_DAP_FLASH_SLE_INTERVAL) return NEAR_DAP_DEBUG_DMA_SLE_INTERVAL;
    return Math.min(NEAR_DAP_MAX_SLE_INTERVAL, Math.max(slots, NEAR_DAP_DEBUG_DMA_SLE_INTERVAL));
}

function formatNearDapFlashDisplay(mode, options = {}) {
    if (mode === "wifi") {
        const host = String(options.wifiHost || "").trim();
        const port = Number(options.wifiPort) || DEFAULT_WIFI_PORT;
        const addr = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
        return `Near-DAP (Wi-Fi ${addr})`;
    }
    const label = mode === "wired" ? "Wired" : "SLE";
    const serialPort = resolveNearDapSerialPort(options);
    return serialPort ? `Near-DAP (${label} ${serialPort})` : `Near-DAP (${label})`;
}

function logicalNearDapEndpoint(options = {}) {
    const mode = resolveNearDapFlashMode(options);
    if (mode === "wifi") {
        const host = String(options.wifiHost || "").trim();
        const port = Number(options.wifiPort) || DEFAULT_WIFI_PORT;
        if (!host) return "";
        return `tcp:${host.includes(":") ? `[${host}]` : host}:${port}`;
    }
    const serialPort = resolveNearDapSerialPort(options);
    return serialPort ? `serial:${serialPort}` : "";
}

/**
 * Exposes a CMSIS-DAP TCP endpoint for OpenOCD flashing:
 * - Wi-Fi mode connects directly to the WS63 TCP DAP server (port 4441).
 * - SLE and wired modes open a NearDapTransport (1.50 ms for a DMA relay, otherwise >= 4.00 ms) and
 *   start a temporary localhost NearDapTcpBridge, guaranteeing teardown in `finally`.
 */
async function withNearDapFlashEndpoint(options, task) {
    const mode = resolveNearDapFlashMode(options);
    const serialPort = resolveNearDapSerialPort(options);
    const probeDisplay = formatNearDapFlashDisplay(mode, { ...options, serialPort });
    const endpoint = logicalNearDapEndpoint({ ...options, mode, serialPort });
    const minTimeoutMs = tcpMinTimeoutMsFor(mode, options.platform);
    if (mode === "wifi") {
        const host = String(options.wifiHost || "").trim();
        const port = Number(options.wifiPort) || DEFAULT_WIFI_PORT;
        if (!host) {
            throw nearDapError("NEARDAP_WIFI_HOST_REQUIRED", "Configure emberprobe.nearDap.wifiHost first", {
                i18nKey: "backend.nearDapWifiHostRequired"
            });
        }
        return task({
            mode,
            host,
            port,
            endpoint,
            anonymous: true,
            minTimeoutMs,
            probeDisplay,
            selectionIdentity: options.selectionIdentity || {
                kind: "tcp",
                endpoint,
                mode,
                peer: "",
                anonymous: true
            },
            status: null
        });
    }

    const createTransport = options.transportFactory || ((opts) => new NearDapTransport(opts));
    const createBridge = options.bridgeFactory || ((opts) => new NearDapTcpBridge(opts));
    const forceInterval = Number(options.forceSleInterval);
    const hasForcedInterval = mode === "sle" && Number.isInteger(forceInterval) && forceInterval >= 2;
    const requestedInterval = hasForcedInterval
        ? Math.min(NEAR_DAP_MAX_SLE_INTERVAL, forceInterval)
        : flashSleIntervalFor(options);
    const requestedDmaInterval = hasForcedInterval ? requestedInterval : dmaFlashIntervalFor(options);
    const negotiatedLimit =
        mode === "sle"
            ? Number.isInteger(Number(options.negotiatedLimit)) && Number(options.negotiatedLimit) >= 1
                ? Math.min(4, Number(options.negotiatedLimit))
                : 3
            : 1;
    const bypassRssiPipelineGate = options.bypassRssiPipelineGate === true;
    const disableWeakRssiRelax = hasForcedInterval || options.disableWeakRssiRelax === true;
    const transport = createTransport({
        port: serialPort,
        wireless: mode === "sle",
        peer: options.peer,
        peerSave: options.peerSave,
        highBaudrate: options.highBaudrate,
        sleInterval: requestedInterval,
        sleRxDmaInterval: requestedDmaInterval,
        linkWaitMs: options.linkWaitMs,
        clock: options.clock,
        portFactory: options.portFactory
    });

    let bridge = null;
    let rateFrozen = false;
    let ratePinned = false;
    try {
        let status = await transport.open();
        if (
            mode === "sle" &&
            !disableWeakRssiRelax &&
            isWeakSleRssi(status?.sleRssi) &&
            status.connInterval < NEAR_DAP_FLASH_SLE_INTERVAL &&
            typeof transport.setConnInterval === "function"
        ) {
            const relaxed = await transport.setConnInterval(NEAR_DAP_FLASH_SLE_INTERVAL).catch(() => null);
            if (relaxed?.ok && relaxed.status) status = relaxed.status;
        }
        if (
            mode === "sle" &&
            Number.isInteger(options.fixedRateTier) &&
            typeof transport.setSleRatePolicy === "function"
        ) {
            ratePinned = await transport.setSleRatePolicy("fixed", options.fixedRateTier).catch(() => false);
        }
        if (
            mode === "sle" &&
            options.freezeAdaptiveRate !== false &&
            typeof transport.setSleFlashFreeze === "function"
        ) {
            rateFrozen = await transport.setSleFlashFreeze(true).catch(() => false);
        }
        bridge = createBridge({
            transport,
            host: "127.0.0.1",
            port: 0,
            // Three requests matched four on the H750 with less queue pressure.
            negotiatedLimit,
            async pipelineReady() {
                const current = await transport.queryStatus();
                return Boolean(
                    current?.hostReady &&
                    current.pipelined &&
                    current.txPhy === "4M" &&
                    current.baudrate === 2000000 &&
                    current.packetSize === 1024 &&
                    current.connInterval === NEAR_DAP_DMA_FLASH_INTERVAL &&
                    (bypassRssiPipelineGate || !isWeakSleRssi(current.sleRssi)) &&
                    (current.features & FW_FEAT_SLE_RX_DMA_ACTIVE) !== 0
                );
            }
        });
        const port = await bridge.start();
        return await task({
            mode,
            host: "127.0.0.1",
            port,
            endpoint,
            anonymous: true,
            minTimeoutMs,
            probeDisplay,
            selectionIdentity: options.selectionIdentity || {
                kind: "serial",
                endpoint,
                mode,
                peer: options.peer || "",
                anonymous: true
            },
            status,
            requestedInterval: mode === "sle" ? requestedDmaInterval : 0,
            negotiatedLimit,
            bypassRssiPipelineGate,
            rateFrozen,
            getBridgeTelemetry: () => bridge?.lastConnectionTelemetry || null
        });
    } finally {
        if (bridge) await bridge.stop().catch(() => {});
        if (rateFrozen && typeof transport.setSleFlashFreeze === "function") {
            await transport.setSleFlashFreeze(false).catch(() => {});
        }
        if (ratePinned && typeof transport.setSleRatePolicy === "function") {
            await transport.setSleRatePolicy("auto", 0).catch(() => {});
        }
        await transport.close().catch(() => {});
    }
}

/**
 * Opens a long-lived CMSIS-DAP TCP endpoint for OpenOCD Debug or RTT over Near-DAP:
 * - Wi-Fi mode connects OpenOCD directly to the board's TCP port (4441).
 * - SLE and wired modes open a NearDapTransport and host a localhost NearDapTcpBridge,
 *   returning a `close()` teardown handle that reports whether resources closed cleanly.
 * @param {Record<string, any>} options
 */
async function openNearDapOpenOcdEndpoint(options = {}) {
    const mode = resolveNearDapFlashMode(options);
    const serialPort = resolveNearDapSerialPort(options);
    const probeDisplay = formatNearDapFlashDisplay(mode, { ...options, serialPort });
    const endpoint = logicalNearDapEndpoint({ ...options, mode, serialPort });
    const minTimeoutMs = tcpMinTimeoutMsFor(mode, options.platform);
    if (mode === "wifi") {
        const host = String(options.wifiHost || "").trim();
        const port = Number(options.wifiPort) || DEFAULT_WIFI_PORT;
        if (!host) {
            throw nearDapError("NEARDAP_WIFI_HOST_REQUIRED", "Configure emberprobe.nearDap.wifiHost first", {
                i18nKey: "backend.nearDapWifiHostRequired"
            });
        }
        return {
            mode,
            host,
            port,
            endpoint,
            anonymous: true,
            minTimeoutMs,
            probeDisplay,
            selectionIdentity: options.selectionIdentity,
            status: null,
            close: async () => true
        };
    }

    const createTransport = options.transportFactory || ((opts) => new NearDapTransport(opts));
    const createBridge = options.bridgeFactory || ((opts) => new NearDapTcpBridge(opts));
    const transport = createTransport({
        port: serialPort,
        wireless: mode === "sle",
        peer: options.peer,
        peerSave: options.peerSave,
        highBaudrate: options.highBaudrate,
        sleInterval: flashSleIntervalFor(options),
        sleRxDmaInterval: dmaDebugIntervalFor(options),
        linkWaitMs: options.linkWaitMs,
        clock: options.clock,
        portFactory: options.portFactory
    });

    let bridge = null;
    try {
        let status = await transport.open();
        if (
            mode === "sle" &&
            isWeakSleRssi(status?.sleRssi) &&
            status.connInterval < NEAR_DAP_FLASH_SLE_INTERVAL &&
            typeof transport.setConnInterval === "function"
        ) {
            const relaxed = await transport.setConnInterval(NEAR_DAP_FLASH_SLE_INTERVAL).catch(() => null);
            if (relaxed?.ok && relaxed.status) status = relaxed.status;
        }
        bridge = createBridge({ transport, host: "127.0.0.1", port: 0 });
        const port = await bridge.start();
        let closed = false;
        return {
            mode,
            host: "127.0.0.1",
            port,
            endpoint,
            anonymous: true,
            minTimeoutMs,
            probeDisplay,
            selectionIdentity: options.selectionIdentity,
            status,
            close: async () => {
                if (closed) return true;
                let ok = true;
                if (bridge) {
                    try {
                        await bridge.stop();
                        bridge = null;
                    } catch {
                        ok = false;
                    }
                }
                try {
                    await transport.close();
                } catch {
                    ok = false;
                }
                if (ok) closed = true;
                return ok;
            }
        };
    } catch (error) {
        if (bridge) await bridge.stop().catch(() => {});
        await transport.close().catch(() => {});
        throw error;
    }
}

/**
 * Deterministic connection identity for Agent and sidebar Flash authorization over Near-DAP.
 * Omits ephemeral session UUIDs and marks the endpoint anonymous so confirmation is always one-time.
 */
function nearDapFlashAuthorizationIdentity(request, prepared) {
    const mode = resolveNearDapFlashMode(prepared);
    const isWifi = mode === "wifi";
    const endpoint = logicalNearDapEndpoint(prepared);
    return {
        backend: "near-dap",
        transportKind: isWifi ? "tcp" : "serial",
        transport: "swd",
        target: request.target,
        probe: NEAR_DAP_FLASH_PROBE,
        openocd: request.openocd || request.executable || "",
        probeSerial: "",
        endpoint,
        adapterSpeedKhz: normalizeAdapterSpeed(request.adapterSpeedKhz || 0),
        anonymous: true,
        selectionIdentity: {
            kind: isWifi ? "tcp" : "serial",
            endpoint,
            mode,
            peer: isWifi ? "" : prepared.peer || "",
            anonymous: true
        }
    };
}

module.exports = {
    NEAR_DAP_FLASH_PROBE,
    NEAR_DAP_FLASH_SPEED_KHZ,
    NEAR_DAP_FLASH_SLE_INTERVAL,
    NEAR_DAP_DEBUG_DMA_SLE_INTERVAL,
    NEAR_DAP_STRONG_RSSI_DBM,
    NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS,
    NEAR_DAP_TCP_MIN_TIMEOUT_MS,
    resolveNearDapFlashMode,
    resolveNearDapSerialPort,
    tcpMinTimeoutMsFor,
    flashSleIntervalFor,
    dmaDebugIntervalFor,
    isWeakSleRssi,
    formatNearDapFlashDisplay,
    logicalNearDapEndpoint,
    nearDapFlashAuthorizationIdentity,
    withNearDapFlashEndpoint,
    openNearDapOpenOcdEndpoint
};
