"use strict";

const net = require("net");
const os = require("os");
const { SYSTEM_CLOCK } = require("./samplingClock");
const { openNearDapSerialPort, normalizeSerialPortName } = require("./nearDapSerial");
const { nearDapError } = require("./nearDapTransport");
const {
    BIN_CMD_EXIT_BIN,
    BIN_CMD_IDENTIFY,
    BIN_CMD_PING,
    BIN_CMD_REBOOT,
    BIN_STATUS_BUSY,
    BIN_STATUS_OK,
    BIN_STATUS_PAYLOAD_SIZE,
    BIN_STATUS_UNKNOWN_CMD,
    DEFAULT_AT_BAUD,
    DEFAULT_HIGH_BAUD,
    DEFAULT_WIFI_PORT,
    BinFrameParser,
    encodeBinFrame,
    normalizeNearDapPeer,
    parseAtPeerLine,
    parseAtRoleLine,
    parseAtScanLine,
    parseAtVerLine,
    parseAtWifiInfoLine,
    parseAtWifiLine,
    parseBinStatus
} = require("./nearDapProtocol");

const WIFI_REASON_ERRORS = Object.freeze({
    AP_NOT_FOUND: {
        code: "NEARDAP_WIFI_AP_NOT_FOUND",
        i18nKey: "neardap.wifiReasonApNotFound",
        message: "Near-DAP could not find the 2.4 GHz Wi-Fi network (AP_NOT_FOUND)"
    },
    AUTH_FAIL: {
        code: "NEARDAP_WIFI_AUTH_FAIL",
        i18nKey: "neardap.wifiReasonAuthFail",
        message: "Near-DAP Wi-Fi authentication failed; verify the password (AUTH_FAIL)"
    },
    ASSOC_FAIL: {
        code: "NEARDAP_WIFI_ASSOC_FAIL",
        i18nKey: "neardap.wifiReasonAssocFail",
        message: "Near-DAP failed to associate with the Wi-Fi access point (ASSOC_FAIL)"
    },
    DHCP_TIMEOUT: {
        code: "NEARDAP_WIFI_DHCP_TIMEOUT",
        i18nKey: "neardap.wifiReasonDhcpTimeout",
        message: "Near-DAP connected to Wi-Fi but did not receive an IPv4 address via DHCP (DHCP_TIMEOUT)"
    }
});

const WIFI_SSID_MAX_BYTES = 32;
const WIFI_KEY_MIN_BYTES = 8;
const WIFI_KEY_MAX_BYTES = 64;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const VIRTUAL_IFACE_RE =
    /\b(vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|loopback|tailscale|zerotier|tun|tap)\b/i;

function nowMs(clock) {
    return clock.monotonicMs?.() ?? clock.now();
}

function sleep(clock, ms) {
    if (!(ms > 0)) return Promise.resolve();
    return new Promise((resolve) => clock.schedule(resolve, ms));
}

function isPrivateIpv4(ip) {
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    if (parts[0] === 10) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    return false;
}

function isLinkLocalIpv4(ip) {
    return ip.startsWith("169.254.");
}

/**
 * Lists local non-internal IPv4 addresses sorted with private physical LAN interfaces first.
 * @param {() => NodeJS.Dict<os.NetworkInterfaceInfo[]>} [networkInterfacesFn]
 * @returns {Array<{ address: string, interfaceName: string, netmask: string, isPrivate: boolean }>}
 */
function detectLocalLanIpv4s(networkInterfacesFn = os.networkInterfaces) {
    const raw = networkInterfacesFn?.() || {};
    const seen = new Set();
    const candidates = [];
    for (const [interfaceName, entries] of Object.entries(raw)) {
        for (const entry of entries || []) {
            if (!entry || entry.internal) continue;
            const family = String(entry.family);
            if (family !== "IPv4" && family !== "4") continue;
            const address = String(entry.address || "").trim();
            if (!net.isIPv4(address) || seen.has(address)) continue;
            seen.add(address);
            candidates.push({
                address,
                interfaceName,
                netmask: String(entry.netmask || ""),
                isPrivate: isPrivateIpv4(address),
                isLinkLocal: isLinkLocalIpv4(address),
                isVirtual: VIRTUAL_IFACE_RE.test(interfaceName)
            });
        }
    }
    const nonLinkLocal = candidates.filter((c) => !c.isLinkLocal);
    const list = nonLinkLocal.length ? nonLinkLocal : candidates;
    list.sort((a, b) => {
        if (a.isPrivate !== b.isPrivate) return a.isPrivate ? -1 : 1;
        if (a.isVirtual !== b.isVirtual) return a.isVirtual ? 1 : -1;
        return a.interfaceName.localeCompare(b.interfaceName) || a.address.localeCompare(b.address);
    });
    return list.map(({ address, interfaceName, netmask, isPrivate }) => ({
        address,
        interfaceName,
        netmask,
        isPrivate
    }));
}

/**
 * Validates SSID, WPA2 key, and allowed PC client IPv4 before sending AT+E5WIFI.
 * @param {{ ssid: string, password: string, clientIpv4: string }} params
 */
function validateWifiProvisionParams({ ssid, password, clientIpv4 }) {
    if (typeof ssid !== "string") {
        throw nearDapError("NEARDAP_WIFI_PARAM_INVALID", "Wi-Fi SSID must be a string", {
            i18nKey: "err.NEARDAP_WIFI_PARAM_INVALID"
        });
    }
    if (ssid.includes("\0")) {
        throw nearDapError("NEARDAP_WIFI_PARAM_INVALID", "Wi-Fi SSID cannot contain NUL bytes", {
            i18nKey: "err.NEARDAP_WIFI_PARAM_INVALID"
        });
    }
    const ssidBytes = Buffer.byteLength(ssid, "utf8");
    if (ssidBytes < 1 || ssidBytes > WIFI_SSID_MAX_BYTES) {
        throw nearDapError("NEARDAP_WIFI_PARAM_INVALID", `Wi-Fi SSID length must be 1..${WIFI_SSID_MAX_BYTES} bytes`, {
            i18nKey: "err.NEARDAP_WIFI_PARAM_INVALID"
        });
    }

    if (typeof password !== "string" || password.includes("\0")) {
        throw nearDapError("NEARDAP_WIFI_PARAM_INVALID", "Wi-Fi password must be a valid string", {
            i18nKey: "err.NEARDAP_WIFI_PARAM_INVALID"
        });
    }
    const keyBytes = Buffer.byteLength(password, "utf8");
    if (keyBytes < WIFI_KEY_MIN_BYTES || keyBytes > WIFI_KEY_MAX_BYTES) {
        throw nearDapError(
            "NEARDAP_WIFI_PARAM_INVALID",
            `Wi-Fi WPA2 password must be ${WIFI_KEY_MIN_BYTES}..63 bytes (or 64 hex PSK characters)`,
            { i18nKey: "err.NEARDAP_WIFI_PARAM_INVALID" }
        );
    }
    if (keyBytes === WIFI_KEY_MAX_BYTES && !HEX_64_RE.test(password)) {
        throw nearDapError("NEARDAP_WIFI_PARAM_INVALID", "A 64-byte Wi-Fi key must be 64 hexadecimal PSK characters", {
            i18nKey: "err.NEARDAP_WIFI_PARAM_INVALID"
        });
    }

    const ip = String(clientIpv4 || "").trim();
    if (!net.isIPv4(ip)) {
        throw nearDapError("NEARDAP_WIFI_PARAM_INVALID", `Invalid client IPv4 address: ${ip}`, {
            i18nKey: "err.NEARDAP_WIFI_PARAM_INVALID"
        });
    }
    const octets = ip.split(".").map((part) => Number.parseInt(part, 10));
    const canonical = octets.join(".");
    if (canonical !== ip || octets[0] === 0 || octets[0] === 127 || octets[0] >= 224) {
        throw nearDapError("NEARDAP_WIFI_PARAM_INVALID", `Client IPv4 must be a unicast LAN address: ${ip}`, {
            i18nKey: "err.NEARDAP_WIFI_PARAM_INVALID"
        });
    }
    return { ssid, clientIpv4: ip };
}

async function probeAndExitBinary(serial, clock, probeTimeoutMs = 150) {
    serial.flushInput?.();
    await serial.write(encodeBinFrame(BIN_CMD_PING, 1));
    const parser = new BinFrameParser();
    const deadline = nowMs(clock) + probeTimeoutMs;
    let inBinary = false;
    while (nowMs(clock) < deadline) {
        const chunk = await serial.readSome(512);
        if (!chunk || !chunk.length) {
            await sleep(clock, 5);
            continue;
        }
        parser.push(chunk);
        let frame;
        while ((frame = parser.popFrame()) !== null) {
            if (
                frame.msgType === BIN_CMD_PING &&
                frame.flags === BIN_STATUS_OK &&
                frame.payload.length >= BIN_STATUS_PAYLOAD_SIZE
            ) {
                inBinary = true;
                break;
            }
        }
        if (inBinary) break;
    }
    if (!inBinary) return false;
    for (let attempt = 0; attempt < 3; attempt++) {
        const seq = 2 + attempt;
        await serial.write(encodeBinFrame(BIN_CMD_EXIT_BIN, seq));
        const exitDeadline = nowMs(clock) + 250;
        let replyStatus = null;
        while (nowMs(clock) < exitDeadline) {
            const chunk = await serial.readSome(256);
            if (!chunk || !chunk.length) {
                await sleep(clock, 5);
                continue;
            }
            parser.push(chunk);
            let frame;
            while ((frame = parser.popFrame()) !== null) {
                if (frame.msgType === BIN_CMD_EXIT_BIN) {
                    replyStatus = frame.flags;
                    break;
                }
            }
            if (replyStatus !== null) break;
        }
        if (replyStatus === BIN_STATUS_OK) return true;
        if (replyStatus === BIN_STATUS_BUSY && attempt < 2) {
            await sleep(clock, 60);
            continue;
        }
        break;
    }
    await sleep(clock, 60);
    return false;
}

const LINUX_AT_READY_TIMEOUT_MS = 1400;
const LINUX_AT_READY_SLICE_MS = 200;

async function waitForLinuxAtReady(serial, clock, timeoutMs = LINUX_AT_READY_TIMEOUT_MS) {
    const deadline = nowMs(clock) + timeoutMs;
    const maxAttempts = Math.max(1, Math.ceil(timeoutMs / LINUX_AT_READY_SLICE_MS));
    for (let attempt = 0; attempt < maxAttempts && nowMs(clock) < deadline; attempt++) {
        await serial.write(Buffer.from("\r\nAT+E5ROLE?\r\n", "ascii"));
        const sliceDeadline = Math.min(deadline, nowMs(clock) + LINUX_AT_READY_SLICE_MS);
        let sawRole = false;
        while (nowMs(clock) < deadline) {
            const limit = sawRole ? deadline : sliceDeadline;
            const remaining = Math.round(limit - nowMs(clock));
            if (remaining <= 0) break;
            const line = await serial.readLine(Math.max(10, remaining));
            if (line === null) break;
            const trimmed = String(line).trim();
            if (!sawRole) {
                if (parseAtRoleLine(trimmed)) sawRole = true;
            } else if (trimmed === "OK" || trimmed === "ERROR") {
                return true;
            }
        }
        if (sawRole) return true;
    }
    return false;
}

/**
 * Opens a Near-DAP serial port, cleanly exits binary mode if active, switches to 115200 AT mode,
 * executes `fn(at)`, and always closes the serial port.
 *
 * @template T
 * @param {string} port
 * @param {{
 *   atBaudrate?: number,
 *   highBaudrate?: number,
 *   clock?: typeof SYSTEM_CLOCK,
 *   portFactory?: (port: string, baudrate: number, opts?: any) => any
 * }} options
 * @param {(at: {
 *   sendCommand: (cmd: string, timeoutMs?: number) => Promise<{ ok: boolean, lines: string[], errorLine: string }>,
 *   sendCommandBuffer: (buf: Buffer, timeoutMs?: number) => Promise<{ ok: boolean, lines: string[], errorLine: string }>
 * }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withNearDapAtSession(port, options, fn) {
    const opts = options || {};
    const cleanPort = normalizeSerialPortName(port);
    if (!cleanPort) throw nearDapError("NEARDAP_INVALID_ARG", "Near-DAP serial port is required");
    const clock = opts.clock || SYSTEM_CLOCK;
    const atBaudrate = Number(opts.atBaudrate) || DEFAULT_AT_BAUD;
    const highBaudrate = Number(opts.highBaudrate) || DEFAULT_HIGH_BAUD;
    const portFactory = opts.portFactory || openNearDapSerialPort;

    const serial = await portFactory(cleanPort, highBaudrate, { clock });
    try {
        const exitedBinary = await probeAndExitBinary(serial, clock, 150);
        await serial.setBaudrate(atBaudrate);
        await serial.write(Buffer.from("\r\n", "ascii"));
        await sleep(clock, 25);
        serial.flushInput?.();
        if (cleanPort.startsWith("/") && !exitedBinary) {
            // Opening a Linux CH340/CH341 tty briefly asserts DTR/RTS before TIOCMBIC clears them,
            // resetting WS63 boards (~300-450 ms before AT is ready); wait for AT+E5ROLE? before commands.
            await waitForLinuxAtReady(serial, clock);
        }

        const sendCommandBuffer = async (cmdBuffer, timeoutMs = 1500) => {
            await serial.write(cmdBuffer);
            const lines = [];
            let errorLine = "";
            const deadline = nowMs(clock) + timeoutMs;
            while (nowMs(clock) < deadline) {
                const remaining = Math.max(20, Math.min(200, Math.round(deadline - nowMs(clock))));
                const line = await serial.readLine(remaining);
                if (line === null) continue;
                const trimmed = String(line).trim();
                if (!trimmed) continue;
                if (trimmed === "OK") return { ok: true, lines, errorLine: "" };
                if (trimmed === "ERROR" || trimmed.startsWith("+CME ERROR")) {
                    errorLine = trimmed;
                    return { ok: false, lines, errorLine };
                }
                lines.push(trimmed);
            }
            throw nearDapError("NEARDAP_TIMEOUT", `Timed out waiting for AT response on ${cleanPort}`);
        };

        const sendCommand = (cmd, timeoutMs = 1500) => sendCommandBuffer(Buffer.from(`${cmd}\r\n`, "ascii"), timeoutMs);

        return await fn({ sendCommand, sendCommandBuffer });
    } finally {
        await serial?.close?.().catch(() => {});
    }
}

function parseBoardInfoFromLines(port, roleLines, peerLines, wifiLines = [], verLines = []) {
    let role = null;
    for (const line of roleLines || []) {
        const parsed = parseAtRoleLine(line);
        if (parsed) role = parsed;
    }
    let peer = null;
    for (const line of peerLines || []) {
        const parsed = parseAtPeerLine(line);
        if (parsed) peer = parsed;
    }
    let wifi = null;
    let wifiInfo = null;
    for (const line of wifiLines || []) {
        const parsed = parseAtWifiLine(line);
        if (parsed) wifi = parsed;
        const parsedInfo = parseAtWifiInfoLine(line);
        if (parsedInfo) wifiInfo = parsedInfo;
    }
    let ver = null;
    for (const line of verLines || []) {
        const parsed = parseAtVerLine(line);
        if (parsed) ver = parsed;
    }
    return {
        port: normalizeSerialPortName(port),
        bootMode: role?.bootMode || "",
        activeRole: role?.activeRole || "",
        linkState: role?.linkState || "",
        localMac: role?.localMac || "",
        peerMac: role?.peerMac || "",
        peerPinned: peer?.pinned === true,
        pinnedMac: peer?.peerMac || "",
        fwVersion: ver?.fwVersion || "",
        gitSha: ver?.gitSha || "",
        maxStreamVars: ver?.maxStreamVars || 0,
        swdOwner: ver?.swdOwner || "NONE",
        sleRssi: ver?.sleRssi ?? null,
        features: ver?.features || 0,
        wifiState: ver?.wifiState || wifi?.state || "",
        wifiRssi: ver?.wifiRssi ?? wifiInfo?.rssi ?? null,
        wifi,
        wifiInfo
    };
}

async function queryBoardInfoInSession(port, at) {
    const roleRes = await at.sendCommand("AT+E5ROLE?", 1200);
    if (!roleRes.ok) {
        throw nearDapError("NEARDAP_IO", `Near-DAP board on ${port} did not respond to AT+E5ROLE?`);
    }
    const peerRes = await at.sendCommand("AT+E5PEER?", 1200).catch(() => ({ ok: false, lines: [] }));
    const wifiRes = await at.sendCommand("AT+E5WIFI?", 1200).catch(() => ({ ok: false, lines: [] }));
    const verRes = await at.sendCommand("AT+E5VER?", 800).catch(() => ({ ok: false, lines: [] }));
    return parseBoardInfoFromLines(
        port,
        roleRes.lines,
        peerRes.ok ? peerRes.lines : [],
        wifiRes.ok ? wifiRes.lines : [],
        verRes.ok ? verRes.lines : []
    );
}

/**
 * Reads role, local/peer MAC, explicit peer pin, and Wi-Fi status from a serial Near-DAP board.
 * @param {string} port
 * @param {object} [options]
 */
async function readNearDapBoardInfo(port, options = {}) {
    return withNearDapAtSession(port, options, (at) => queryBoardInfoInSession(port, at));
}

async function verifyNearDapBoard(at, expectedLocalMac = "") {
    const response = await at.sendCommand("AT+E5ROLE?", 1200);
    const board = response.ok && response.lines.map(parseAtRoleLine).find(Boolean);
    if (!board) throw nearDapError("NEARDAP_IO", "Missing Near-DAP board identity");
    if (expectedLocalMac && board.localMac !== expectedLocalMac) {
        throw nearDapError("NEARDAP_BOARD_CHANGED", "The Near-DAP board on the selected port changed", {
            i18nKey: "neardap.boardChanged"
        });
    }
    return board;
}

function parseScanTargets(lines) {
    const byMac = new Map();
    for (const line of lines || []) {
        const entry = parseAtScanLine(line);
        if (!entry || entry.none) continue;
        const prev = byMac.get(entry.mac);
        if (!prev || entry.ageMs < prev.ageMs || (entry.ageMs === prev.ageMs && entry.rssi > prev.rssi)) {
            byMac.set(entry.mac, {
                mac: entry.mac,
                rssi: entry.rssi,
                pinnedTo: entry.pinnedTo,
                ageMs: entry.ageMs
            });
        }
    }
    return [...byMac.values()].sort((a, b) => b.rssi - a.rssi || a.ageMs - b.ageMs);
}

/**
 * Scans nearby advertising Near-DAP TARGET boards using AT+E5SCAN?.
 * @param {string} port
 * @param {{
 *   ensureHost?: boolean,
 *   restoreAutoIfChanged?: boolean,
 *   scanWindowMs?: number,
 *   atBaudrate?: number,
 *   highBaudrate?: number,
 *   clock?: typeof SYSTEM_CLOCK,
 *   portFactory?: any
 * }} [options]
 */
async function scanNearDapTargets(port, options = {}) {
    const clock = options.clock || SYSTEM_CLOCK;
    const scanWindowMs = options.scanWindowMs === undefined ? 2000 : Math.max(0, Number(options.scanWindowMs) || 0);
    return withNearDapAtSession(port, options, async (at) => {
        let board = await queryBoardInfoInSession(port, at);
        // Prefer v0.2+ active multi-target scan (`AT+E5SCAN=<ms>`), which discovers all nearby targets
        // without auto-connecting or leaving the board stuck in HOST mode.
        const activeDurationMs = Math.max(200, Math.min(3000, scanWindowMs || 1200));
        const activeRes = await at
            .sendCommand(`AT+E5SCAN=${activeDurationMs}`, activeDurationMs + 4000)
            .catch(() => ({ ok: false, lines: [] }));
        if (activeRes.ok) {
            const targets = parseScanTargets(activeRes.lines);
            board = await queryBoardInfoInSession(port, at);
            return { board, targets, active: true };
        }

        // Legacy firmware fallback: switch to HOST briefly and query cached AT+E5SCAN?.
        let switchedToHost = false;
        if (options.ensureHost !== false && board.activeRole !== "HOST") {
            const setRes = await at.sendCommand("AT+E5ROLE=HOST", 1500);
            if (setRes.ok) {
                switchedToHost = true;
                if (scanWindowMs > 0) await sleep(clock, scanWindowMs);
            }
        }
        let scanRes = await at.sendCommand("AT+E5SCAN?", 1500);
        if (!scanRes.ok) {
            throw nearDapError(
                "NEARDAP_UNSUPPORTED_FIRMWARE",
                "This Near-DAP firmware does not support AT+E5SCAN?; flash the latest unified firmware.",
                { i18nKey: "neardap.scanUnsupported" }
            );
        }
        let targets = parseScanTargets(scanRes.lines);
        if (!targets.length && !switchedToHost && scanWindowMs > 0 && board.linkState !== "READY") {
            await sleep(clock, Math.min(scanWindowMs, 1500));
            scanRes = await at.sendCommand("AT+E5SCAN?", 1500);
            if (scanRes.ok) targets = parseScanTargets(scanRes.lines);
        }
        if (switchedToHost && options.restoreAutoIfChanged && board.bootMode === "AUTO") {
            await at.sendCommand("AT+E5ROLE=AUTO", 1200).catch(() => {});
        }
        board = await queryBoardInfoInSession(port, at);
        return { board, targets, active: false };
    });
}

/**
 * Configures or clears explicit SLE peer pinning via AT+E5PEER=<MAC|ANY>[,SAVE].
 * @param {string} port
 * @param {string} peer
 * @param {{
 *   persist?: boolean,
 *   expectedLocalMac?: string,
 *   atBaudrate?: number,
 *   highBaudrate?: number,
 *   clock?: typeof SYSTEM_CLOCK,
 *   portFactory?: any
 * }} [options]
 */
async function configureNearDapPeer(port, peer, options = {}) {
    const normalized = normalizeNearDapPeer(peer);
    if (!normalized) {
        throw nearDapError("NEARDAP_PEER_INVALID", "Specify a 12-hex peer MAC or ANY to clear pinning", {
            i18nKey: "err.NEARDAP_PEER_INVALID"
        });
    }
    const persist = options.persist !== false;
    return withNearDapAtSession(port, options, async (at) => {
        const before = await verifyNearDapBoard(at, options.expectedLocalMac);
        if (normalized !== "ANY" && before.localMac && normalized === before.localMac) {
            throw nearDapError(
                "NEARDAP_PEER_INVALID",
                `Near-DAP peer MAC cannot match local board MAC (${before.localMac})`,
                { i18nKey: "err.NEARDAP_PEER_INVALID" }
            );
        }
        const cmd = persist ? `AT+E5PEER=${normalized},SAVE` : `AT+E5PEER=${normalized}`;
        const res = await at.sendCommand(cmd, 1500);
        if (!res.ok) {
            throw nearDapError(
                "NEARDAP_PEER_INVALID",
                `Near-DAP rejected AT+E5PEER command (${res.errorLine || "ERROR"})`,
                {
                    i18nKey: "err.NEARDAP_PEER_INVALID"
                }
            );
        }
        return queryBoardInfoInSession(port, at);
    });
}

/**
 * Clears all stored SLE bonding/pairing entries on a serial Near-DAP board via AT+E5ROLE=UNPAIR.
 * @param {string} port
 * @param {{ expectedLocalMac?: string, highBaudrate?: number, portFactory?: any }} [options]
 */
async function unpairNearDapBoard(port, options = {}) {
    return withNearDapAtSession(port, options, async (at) => {
        await verifyNearDapBoard(at, options.expectedLocalMac);
        const res = await at.sendCommand("AT+E5ROLE=UNPAIR", 1500);
        if (!res.ok) {
            throw nearDapError("NEARDAP_STATUS", `Near-DAP rejected AT+E5ROLE=UNPAIR (${res.errorLine || "ERROR"})`);
        }
        return queryBoardInfoInSession(port, at);
    });
}

function assertWifiProvisioningActive(signal) {
    if (signal?.aborted) {
        throw nearDapError("NEARDAP_CANCELLED", "Near-DAP Wi-Fi provisioning cancelled");
    }
}

/**
 * Provisions a serial-connected Near-DAP board onto 2.4 GHz Wi-Fi via AT+E5WIFI and waits until READY.
 * Temporary password buffers are zeroed immediately after transmission and never logged.
 *
 * @param {string} port
 * @param {{ ssid: string, password: string, clientIpv4: string, persist?: boolean }} params
 * @param {{
 *   timeoutMs?: number,
 *   pollIntervalMs?: number,
 *   expectedLocalMac?: string,
 *   atBaudrate?: number,
 *   highBaudrate?: number,
 *   onProgress?: (status: { state: string, ipv4: string, port: number, info?: any }) => void,
 *   signal?: { aborted?: boolean },
 *   clock?: typeof SYSTEM_CLOCK,
 *   portFactory?: any
 * }} [options]
 */
async function configureNearDapWifi(port, params, options = {}) {
    const validated = validateWifiProvisionParams(params);
    const persist = params?.persist === true;
    const clock = options.clock || SYSTEM_CLOCK;
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000;
    const pollIntervalMs = Number(options.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : 500;
    const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
    const signal = options.signal || null;
    assertWifiProvisioningActive(signal);

    return withNearDapAtSession(port, options, async (at) => {
        const board = await verifyNearDapBoard(at, options.expectedLocalMac);
        assertWifiProvisioningActive(signal);
        const ssidBuf = Buffer.from(validated.ssid, "utf8");
        const keyBuf = Buffer.from(params.password, "utf8");
        const saveSuffix = persist ? ",SAVE" : "";
        const cmdBuf = Buffer.from(
            `AT+E5WIFI=${ssidBuf.toString("hex").toUpperCase()},${keyBuf.toString("hex").toUpperCase()},${validated.clientIpv4}${saveSuffix}\r\n`,
            "ascii"
        );
        let setRes;
        try {
            setRes = await at.sendCommandBuffer(cmdBuf, 2500);
        } finally {
            keyBuf.fill(0);
            cmdBuf.fill(0);
        }
        if (!setRes.ok) {
            throw nearDapError("NEARDAP_WIFI_FAILED", "Near-DAP rejected Wi-Fi configuration", {
                i18nKey: "neardap.wifiRejected"
            });
        }

        try {
            const deadline = nowMs(clock) + timeoutMs;
            let lastKey = "";
            let lastState = "JOINING";
            let offPolls = 0;

            while (nowMs(clock) < deadline) {
                assertWifiProvisioningActive(signal);
                const queryRes = await at.sendCommand("AT+E5WIFI?", 1500);
                let status = null;
                let wifiInfo = null;
                for (const line of queryRes.lines) {
                    const parsed = parseAtWifiLine(line);
                    if (parsed) status = parsed;
                    const parsedInfo = parseAtWifiInfoLine(line);
                    if (parsedInfo) wifiInfo = parsedInfo;
                }
                if (status) {
                    lastState = status.state;
                    const reason = wifiInfo?.reason || "NONE";
                    const progressKey = `${status.state}:${status.ipv4}:${status.port}:${reason}`;
                    if (progressKey !== lastKey) {
                        lastKey = progressKey;
                        onProgress?.({ ...status, ...(wifiInfo ? { info: wifiInfo } : {}) });
                    }
                    assertWifiProvisioningActive(signal);
                    if (status.state === "READY" && status.ipv4 && status.ipv4 !== "0.0.0.0") {
                        const tcpPort = status.port || DEFAULT_WIFI_PORT;
                        return {
                            state: "READY",
                            ipv4: status.ipv4,
                            port: tcpPort,
                            host: `${status.ipv4}:${tcpPort}`,
                            localMac: board.localMac,
                            rssi: wifiInfo?.rssi ?? null,
                            channel: wifiInfo?.channel ?? 0,
                            saved: wifiInfo ? wifiInfo.saved : persist
                        };
                    }
                    if (status.state === "UNAVAILABLE") {
                        throw nearDapError("NEARDAP_WIFI_UNAVAILABLE", "Near-DAP Wi-Fi subsystem is unavailable", {
                            i18nKey: "neardap.wifiUnavailable"
                        });
                    }
                    if (reason === "AP_NOT_FOUND" || reason === "AUTH_FAIL") {
                        const spec = WIFI_REASON_ERRORS[reason];
                        throw nearDapError(spec.code, spec.message, {
                            i18nKey: spec.i18nKey,
                            reason
                        });
                    }
                    if (
                        (status.state === "RETRY" || status.state === "OFF") &&
                        (reason === "ASSOC_FAIL" || reason === "DHCP_TIMEOUT")
                    ) {
                        const spec = WIFI_REASON_ERRORS[reason];
                        throw nearDapError(spec.code, spec.message, {
                            i18nKey: spec.i18nKey,
                            reason
                        });
                    }
                    offPolls = status.state === "OFF" ? offPolls + 1 : 0;
                    if (offPolls >= 2) {
                        throw nearDapError("NEARDAP_WIFI_FAILED", "Near-DAP Wi-Fi stopped unexpectedly", {
                            i18nKey: "neardap.wifiFailed"
                        });
                    }
                }
                await sleep(clock, pollIntervalMs);
            }

            throw nearDapError(
                "NEARDAP_WIFI_TIMEOUT",
                `Timed out waiting for Near-DAP Wi-Fi READY (last=${lastState})`,
                {
                    i18nKey: "neardap.wifiTimeout",
                    i18nParams: { state: lastState }
                }
            );
        } catch (error) {
            await at.sendCommand("AT+E5WIFI", 1500).catch(() => {});
            throw error;
        }
    });
}

/**
 * Queries current Wi-Fi state (and optional +E5WIFIINFO diagnostics) via AT+E5WIFI?.
 * @param {string} port
 * @param {object} [options]
 */
async function queryNearDapWifiStatus(port, options = {}) {
    return withNearDapAtSession(port, options, async (at) => {
        const res = await at.sendCommand("AT+E5WIFI?", 1500);
        if (!res.ok) {
            throw nearDapError("NEARDAP_WIFI_UNAVAILABLE", "Near-DAP firmware does not support AT+E5WIFI?", {
                i18nKey: "neardap.wifiUnavailable"
            });
        }
        let status = null;
        let info = null;
        for (const line of res.lines) {
            const parsed = parseAtWifiLine(line);
            if (parsed) status = parsed;
            const parsedInfo = parseAtWifiInfoLine(line);
            if (parsedInfo) info = parsedInfo;
        }
        if (status) return info ? { ...status, info } : status;
        throw nearDapError("NEARDAP_PROTOCOL", "Missing +E5WIFI response line");
    });
}

/**
 * Stops Near-DAP Wi-Fi mode via AT+E5WIFI (restoring normal SLE/serial operation).
 * @param {string} port
 * @param {{ expectedLocalMac?: string, highBaudrate?: number, portFactory?: any }} [options]
 */
async function stopNearDapWifi(port, options = {}) {
    return withNearDapAtSession(port, options, async (at) => {
        await verifyNearDapBoard(at, options.expectedLocalMac);
        const res = await at.sendCommand("AT+E5WIFI", 1500);
        if (!res.ok) {
            throw nearDapError(
                "NEARDAP_WIFI_FAILED",
                `Near-DAP rejected AT+E5WIFI stop (${res.errorLine || "ERROR"})`,
                {
                    i18nKey: "neardap.wifiFailed"
                }
            );
        }
        const check = await at.sendCommand("AT+E5WIFI?", 1200).catch(() => ({ ok: false, lines: [] }));
        for (const line of check.lines || []) {
            const parsed = parseAtWifiLine(line);
            if (parsed) return parsed;
        }
        return { state: "OFF", ipv4: "0.0.0.0", port: DEFAULT_WIFI_PORT };
    });
}

async function sendSingleBinCmd(serial, clock, msgType, payload, timeoutMs = 400) {
    const seq = 3;
    const parser = new BinFrameParser();
    await serial.write(encodeBinFrame(msgType, seq, payload));
    const deadline = nowMs(clock) + timeoutMs;
    while (nowMs(clock) < deadline) {
        const chunk = await serial.readSome(256);
        if (!chunk || !chunk.length) {
            await sleep(clock, 5);
            continue;
        }
        parser.push(chunk);
        let frame;
        while ((frame = parser.popFrame()) !== null) {
            if (frame.msgType === msgType && frame.seq === seq) {
                return { status: frame.flags, payload: frame.payload };
            }
        }
    }
    return null;
}

async function probeBinaryStatus(serial, clock, timeoutMs = 120) {
    serial.flushInput?.();
    await serial.write(encodeBinFrame(BIN_CMD_PING, 1));
    const parser = new BinFrameParser();
    const deadline = nowMs(clock) + timeoutMs;
    while (nowMs(clock) < deadline) {
        const chunk = await serial.readSome(512);
        if (!chunk || !chunk.length) {
            await sleep(clock, 5);
            continue;
        }
        parser.push(chunk);
        let frame;
        while ((frame = parser.popFrame()) !== null) {
            if (
                frame.msgType === BIN_CMD_PING &&
                frame.flags === BIN_STATUS_OK &&
                frame.payload.length >= BIN_STATUS_PAYLOAD_SIZE
            ) {
                return parseBinStatus(frame.payload);
            }
        }
    }
    return null;
}

/**
 * Flashes the Near-DAP board's RGB LED fast white to physically locate it (`BIN_CMD_IDENTIFY` or `AT+E5ID`).
 * @param {string} port
 * @param {{ durationMs?: number, expectedLocalMac?: string, highBaudrate?: number, atBaudrate?: number, clock?: typeof SYSTEM_CLOCK, portFactory?: any }} [options]
 */
async function identifyNearDapBoard(port, options = {}) {
    const cleanPort = normalizeSerialPortName(port);
    if (!cleanPort) throw nearDapError("NEARDAP_INVALID_ARG", "Near-DAP serial port is required");
    const durationMs = Math.max(0, Math.min(10000, Math.round(Number(options.durationMs ?? 3000))));
    const clock = options.clock || SYSTEM_CLOCK;
    const highBaudrate = Number(options.highBaudrate) || DEFAULT_HIGH_BAUD;
    const portFactory = options.portFactory || openNearDapSerialPort;

    // Try binary BIN_CMD_IDENTIFY directly if the board is already in binary mode (zero mode disruption).
    const serial = await portFactory(cleanPort, highBaudrate, { clock });
    try {
        const binStatus = await probeBinaryStatus(serial, clock, 120);
        if (binStatus) {
            if (options.expectedLocalMac && binStatus.localMac && binStatus.localMac !== options.expectedLocalMac) {
                throw nearDapError("NEARDAP_BOARD_CHANGED", "The Near-DAP board on the selected port changed", {
                    i18nKey: "neardap.boardChanged"
                });
            }
            const payload = Buffer.alloc(2);
            payload.writeUInt16LE(durationMs, 0);
            const res = await sendSingleBinCmd(serial, clock, BIN_CMD_IDENTIFY, payload, 500);
            if (res && res.status === BIN_STATUS_OK) {
                return { ok: true, port: cleanPort, durationMs, via: "binary" };
            }
            if (res && res.status === BIN_STATUS_UNKNOWN_CMD) {
                throw nearDapError("NEARDAP_UNSUPPORTED_FIRMWARE", "Near-DAP firmware does not support LED identify", {
                    i18nKey: "neardap.identifyUnsupported"
                });
            }
        }
    } finally {
        await serial?.close?.().catch(() => {});
    }

    return withNearDapAtSession(cleanPort, options, async (at) => {
        if (options.expectedLocalMac) await verifyNearDapBoard(at, options.expectedLocalMac);
        const res = await at.sendCommand(`AT+E5ID=${durationMs}`, 1500);
        if (!res.ok) {
            throw nearDapError(
                "NEARDAP_UNSUPPORTED_FIRMWARE",
                `Near-DAP firmware does not support AT+E5ID (${res.errorLine || "ERROR"})`,
                { i18nKey: "neardap.identifyUnsupported" }
            );
        }
        return { ok: true, port: cleanPort, durationMs, via: "at" };
    });
}

/**
 * Cleanly reboots a serial-attached Near-DAP board (`BIN_CMD_REBOOT` or `AT+RST`).
 * @param {string} port
 * @param {{ expectedLocalMac?: string, highBaudrate?: number, atBaudrate?: number, clock?: typeof SYSTEM_CLOCK, portFactory?: any }} [options]
 */
async function rebootNearDapBoard(port, options = {}) {
    const cleanPort = normalizeSerialPortName(port);
    if (!cleanPort) throw nearDapError("NEARDAP_INVALID_ARG", "Near-DAP serial port is required");
    const clock = options.clock || SYSTEM_CLOCK;
    const highBaudrate = Number(options.highBaudrate) || DEFAULT_HIGH_BAUD;
    const portFactory = options.portFactory || openNearDapSerialPort;

    const serial = await portFactory(cleanPort, highBaudrate, { clock });
    try {
        const binStatus = await probeBinaryStatus(serial, clock, 120);
        if (binStatus) {
            if (options.expectedLocalMac && binStatus.localMac && binStatus.localMac !== options.expectedLocalMac) {
                throw nearDapError("NEARDAP_BOARD_CHANGED", "The Near-DAP board on the selected port changed", {
                    i18nKey: "neardap.boardChanged"
                });
            }
            const res = await sendSingleBinCmd(serial, clock, BIN_CMD_REBOOT, Buffer.alloc(0), 500);
            if (res && res.status === BIN_STATUS_OK) {
                return { ok: true, port: cleanPort, via: "binary" };
            }
        }
    } finally {
        await serial?.close?.().catch(() => {});
    }

    return withNearDapAtSession(cleanPort, options, async (at) => {
        if (options.expectedLocalMac) await verifyNearDapBoard(at, options.expectedLocalMac);
        const res = await at.sendCommand("AT+RST", 1500).catch(() => ({ ok: true, lines: [], errorLine: "" }));
        if (res && res.ok === false) {
            throw nearDapError("NEARDAP_STATUS", `Near-DAP rejected AT+RST (${res.errorLine || "ERROR"})`);
        }
        return { ok: true, port: cleanPort, via: "at" };
    });
}

module.exports = {
    detectLocalLanIpv4s,
    validateWifiProvisionParams,
    withNearDapAtSession,
    readNearDapBoardInfo,
    scanNearDapTargets,
    configureNearDapPeer,
    unpairNearDapBoard,
    configureNearDapWifi,
    queryNearDapWifiStatus,
    stopNearDapWifi,
    identifyNearDapBoard,
    rebootNearDapBoard
};
