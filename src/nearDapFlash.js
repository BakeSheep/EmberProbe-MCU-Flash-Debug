"use strict";

const { CACHE_KEYS } = require("./cacheKeys");
const { NEAR_DAP_FLASH_SPEED_KHZ } = require("./hardware/openocdFlash");
const { normalizeAdapterSpeed } = require("./hardware/probeConnection");
const { DEFAULT_WIFI_PORT } = require("./nearDapProtocol");
const { NearDapTransport, nearDapError } = require("./nearDapTransport");
const { NearDapTcpBridge } = require("./nearDapTcpBridge");

const NEAR_DAP_FLASH_PROBE = "cmsis-dap-tcp.cfg";
// 1.50 ms SLE connection interval cuts synchronous OpenOCD request/response RTT ~2.5x vs 4.00 ms streaming interval.
const NEAR_DAP_FLASH_SLE_INTERVAL = 0x0c;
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

function tcpMinTimeoutMsFor(mode, platform = process.platform) {
    if (platform === "win32") return NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS;
    return NEAR_DAP_TCP_MIN_TIMEOUT_MS[mode] || NEAR_DAP_TCP_MIN_TIMEOUT_MS.sle;
}

function resolveNearDapFlashMode(options = {}) {
    if (options.mode === "wifi" || options.wifi === true) return "wifi";
    if (options.mode === "wired" || options.wireless === false) return "wired";
    return "sle";
}

function flashSleIntervalFor(options = {}) {
    if (resolveNearDapFlashMode(options) !== "sle") return 0;
    const configured = Number(options.sleInterval);
    if (Number.isInteger(configured) && configured >= 2) {
        return Math.min(configured, NEAR_DAP_FLASH_SLE_INTERVAL);
    }
    return NEAR_DAP_FLASH_SLE_INTERVAL;
}

function formatNearDapFlashDisplay(mode, options = {}) {
    if (mode === "wifi") {
        const host = options.wifiHost || "";
        const port = Number(options.wifiPort) || DEFAULT_WIFI_PORT;
        const addr = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
        return `Near-DAP (Wi-Fi ${addr})`;
    }
    const label = mode === "wired" ? "Wired" : "SLE";
    return options.port ? `Near-DAP (${label} ${options.port})` : `Near-DAP (${label})`;
}

/**
 * Builds the OpenOCD flash options shared by sidebar and Agent downloads over Near-DAP.
 * Enables automatic SWD clock boost (8 MHz -> WS63 fast SWD mode) with 3x CPUID verification and slow fallback,
 * while preserving user-configured explicit adapterSpeedKhz overrides and 3-pin SWD software reset (`reset_config none`).
 */
function buildNearDapOpenOcdFlashOptions(endpoint, base = {}) {
    return {
        probe: NEAR_DAP_FLASH_PROBE,
        probeDisplay: endpoint.probeDisplay,
        transport: "swd",
        cmsisDapTcp: {
            host: endpoint.host,
            port: endpoint.port,
            minTimeoutMs: endpoint.minTimeoutMs
        },
        resetConfig: "none",
        backendKind: "tcp",
        allowFlashSpeedBoost: true,
        flashSpeedKhz: NEAR_DAP_FLASH_SPEED_KHZ,
        allowHighRtt: true,
        adapterSpeedKhz: normalizeAdapterSpeed(base.adapterSpeedKhz || 0),
        ...(endpoint.selectionIdentity ? { selectionIdentity: endpoint.selectionIdentity } : {})
    };
}

/**
 * Exposes a CMSIS-DAP TCP endpoint for OpenOCD flashing:
 * - Wi-Fi mode connects directly to the WS63 TCP DAP server (port 4441).
 * - SLE and wired modes open a NearDapTransport (with low-RTT 1.50 ms SLE interval in SLE mode) and
 *   start a temporary localhost NearDapTcpBridge, guaranteeing teardown in `finally`.
 */
async function withNearDapFlashEndpoint(options, task) {
    const mode = resolveNearDapFlashMode(options);
    const probeDisplay = formatNearDapFlashDisplay(mode, options);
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
            minTimeoutMs: tcpMinTimeoutMsFor(mode, options.platform),
            probeDisplay,
            selectionIdentity: options.selectionIdentity,
            status: null
        });
    }

    const createTransport = options.transportFactory || ((opts) => new NearDapTransport(opts));
    const createBridge = options.bridgeFactory || ((opts) => new NearDapTcpBridge(opts));
    const transport = createTransport({
        port: options.port,
        wireless: mode === "sle",
        peer: options.peer,
        peerSave: options.peerSave,
        highBaudrate: options.highBaudrate,
        sleInterval: flashSleIntervalFor(options),
        linkWaitMs: options.linkWaitMs,
        clock: options.clock,
        portFactory: options.portFactory
    });

    let bridge = null;
    try {
        const status = await transport.open();
        bridge = createBridge({ transport, host: "127.0.0.1", port: 0 });
        const port = await bridge.start();
        return await task({
            mode,
            host: "127.0.0.1",
            port,
            minTimeoutMs: tcpMinTimeoutMsFor(mode, options.platform),
            probeDisplay,
            selectionIdentity: options.selectionIdentity,
            status
        });
    } finally {
        if (bridge) await bridge.stop().catch(() => {});
        await transport.close().catch(() => {});
    }
}

/**
 * Executes a sidebar firmware download through Near-DAP with boosted SWD clock and automatic slow fallback.
 */
async function downloadNearDapFlash(host, vscode, backendApi, options = {}, onProgress) {
    options.assertActive?.();
    const config = vscode.workspace.getConfiguration("emberprobe");
    const configuredExecutable = config.get("openocdPath", "openocd");
    const executable = await host._resolveOpenOcdPath(configuredExecutable);
    if (!executable) {
        throw Object.assign(new Error("OpenOCD is required for Near-DAP flashing"), {
            code: "OPENOCD_NOT_FOUND",
            i18nKey: "notice.openocdRequired"
        });
    }
    const target = options.target || host._context?.workspaceState?.get(CACHE_KEYS.mcuCore);
    if (!target) {
        throw Object.assign(new Error("Select the target MCU configuration before flashing"), {
            code: "NEARDAP_TARGET_REQUIRED",
            i18nKey: "msg.configIncomplete"
        });
    }
    const prepared = await backendApi.prepareConnection(options);
    options.assertActive?.();
    const adapterSpeedKhz = normalizeAdapterSpeed(config.get("adapterSpeedKhz", 0));

    return withNearDapFlashEndpoint(
        {
            ...prepared,
            transportFactory: backendApi.transportFactory,
            bridgeFactory: backendApi.bridgeFactory
        },
        async (endpoint) => {
            options.assertActive?.();
            return host._flashService.download(
                vscode,
                {
                    executable,
                    backend: "near-dap",
                    elf: options.elf,
                    cwd: options.cwd,
                    target,
                    ...buildNearDapOpenOcdFlashOptions(endpoint, { adapterSpeedKhz }),
                    onDownloaded: (image) =>
                        options.onDownloaded?.({
                            ...image,
                            connection: backendApi.connectionIdentity({
                                ...prepared,
                                target,
                                adapterSpeedKhz,
                                probeSerial: endpoint.status?.localMac || undefined
                            })
                        }),
                    assertActive: options.assertActive
                },
                onProgress
            );
        }
    );
}

/**
 * Deterministic connection identity for Agent Flash confirmation over Near-DAP.
 * Omits ephemeral session UUIDs and marks the endpoint anonymous so confirmation is always one-time.
 */
function nearDapFlashAuthorizationIdentity(request, prepared) {
    const mode = resolveNearDapFlashMode(prepared);
    const isWifi = mode === "wifi";
    const host = String(prepared.wifiHost || "").trim();
    const port = Number(prepared.wifiPort) || DEFAULT_WIFI_PORT;
    const endpoint = isWifi ? `tcp:${host.includes(":") ? `[${host}]` : host}:${port}` : `serial:${prepared.port}`;
    return {
        backend: "near-dap",
        transport: "swd",
        target: request.target,
        probe: NEAR_DAP_FLASH_PROBE,
        openocd: request.executable,
        probeSerial: "",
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
    NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS,
    NEAR_DAP_TCP_MIN_TIMEOUT_MS,
    tcpMinTimeoutMsFor,
    flashSleIntervalFor,
    formatNearDapFlashDisplay,
    buildNearDapOpenOcdFlashOptions,
    nearDapFlashAuthorizationIdentity,
    withNearDapFlashEndpoint,
    downloadNearDapFlash
};
