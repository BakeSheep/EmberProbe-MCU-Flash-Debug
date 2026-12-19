"use strict";

const dgram = require("dgram");
const net = require("net");
const os = require("os");
const { SYSTEM_CLOCK } = require("./samplingClock");
const {
    BIN_CMD_PING,
    BIN_STATUS_OK,
    BIN_STATUS_PAYLOAD_SIZE,
    DEFAULT_HIGH_BAUD,
    DEFAULT_WIFI_PORT,
    MDNS_MULTICAST_ADDR,
    MDNS_PORT,
    MDNS_SERVICE_TYPE,
    TCP_STATUS_REQ_TYPE,
    TCP_STATUS_RSP_TYPE,
    WIFI_DISCOVERY_PORT,
    WIFI_DISCOVERY_REQUEST,
    BinFrameParser,
    TcpDapFrameParser,
    encodeBinFrame,
    encodeMdnsPtrQuery,
    encodeTcpDapPacket,
    parseAtStatLine,
    parseBinStatus,
    parseMdnsNearDapReply,
    parseNearDapWifiHost,
    parseWifiDiscoveryReply
} = require("./nearDapProtocol");
const { normalizeSerialPortName, openSerialPort } = require("./hardware/serialTransport");
const {
    KNOWN_UART_VID_PIDS,
    extractComPort,
    canonicalPortKey,
    listWindowsSerialCandidates: listGenericWindowsSerialCandidates,
    listLinuxSerialCandidates: listGenericLinuxSerialCandidates,
    listCandidateSerialPorts: listGenericCandidateSerialPorts
} = require("./hardware/serialDiscovery");
const { scanWifiNetworks } = require("./hardware/wifiScanner");

const DEFAULT_BINARY_PROBE_TIMEOUT_MS = 90;
const DEFAULT_AT_PROBE_TIMEOUT_MS = 220;
const DEFAULT_LINUX_AT_PROBE_TIMEOUT_MS = 1200;
const LINUX_AT_RETRY_INTERVAL_MS = 200;
const WIFI_STARTUP_TIMEOUT_MS = 10000;
const WIFI_STARTUP_POLL_MS = 500;
const DEFAULT_NEGATIVE_TTL_MS = 300000;
const TCP_PROBE_DEFAULT_TIMEOUT_MS = 450;
// A routed probe can complete the TCP handshake quickly while the first status
// frame is delayed by the board's Wi-Fi task. Keep a known endpoint alive long
// enough to cover that cold-start response.
const TCP_PROBE_HINT_TIMEOUT_MS = 1300;

const CANDIDATE_NAME_PATTERN = /near[- _]?dap|e528h|ws63|ch340|ch330|ch341|ch343|ch9102|cp210|usb[- ]?serial/i;
const DEDICATED_NEARDAP_NAME_PATTERN = /near[- _]?dap|e528h|ws63/i;

function isNearDapSerialCandidate({ vid = "", pid = "", name = "" } = {}) {
    const key = `${String(vid).toLowerCase()}:${String(pid).toLowerCase()}`;
    if (KNOWN_UART_VID_PIDS.has(key)) return true;
    return CANDIDATE_NAME_PATTERN.test(String(name || ""));
}

function isDedicatedNearDapCandidate(candidate = {}) {
    if (DEDICATED_NEARDAP_NAME_PATTERN.test(String(candidate.name || ""))) return true;
    return String(candidate.instanceId || "").startsWith("configured:");
}

function nearDapDeviceId(port) {
    const clean = normalizeSerialPortName(port);
    return clean ? `near-dap:${clean}` : "";
}

function portFromNearDapDeviceId(deviceId) {
    if (typeof deviceId !== "string" || !deviceId.startsWith("near-dap:")) return "";
    return normalizeSerialPortName(deviceId.slice("near-dap:".length));
}

function listWindowsSerialCandidates(options = {}) {
    return listGenericWindowsSerialCandidates({
        ...options,
        matchCandidate: isNearDapSerialCandidate,
        deviceIdForPort: nearDapDeviceId
    });
}

async function listLinuxSerialCandidates(options = {}) {
    return listGenericLinuxSerialCandidates({
        ...options,
        matchCandidate: isNearDapSerialCandidate,
        deviceIdForPort: nearDapDeviceId
    });
}

async function listCandidateSerialPorts(options = {}) {
    return listGenericCandidateSerialPorts({
        ...options,
        matchCandidate: isNearDapSerialCandidate,
        deviceIdForPort: nearDapDeviceId
    });
}

async function queryAtStatOnce(serial, clock, deadlineMs, sliceMs) {
    const nowMs = () => clock.monotonicMs?.() ?? clock.now();
    await serial.write(Buffer.from("\r\nAT+E5STAT?\r\n", "ascii"));
    const sliceDeadline = Math.min(deadlineMs, nowMs() + sliceMs);
    let stat = null;
    while (nowMs() < deadlineMs) {
        const limit = stat ? deadlineMs : sliceDeadline;
        const remaining = Math.round(limit - nowMs());
        if (remaining <= 0) break;
        const line = await serial.readLine(Math.max(10, remaining));
        if (line === null) break;
        const trimmed = String(line).trim();
        if (!stat) {
            const parsed = parseAtStatLine(trimmed);
            if (parsed) stat = parsed;
        } else if (trimmed === "OK" || trimmed === "ERROR") {
            return { stat, done: true };
        }
    }
    return { stat, done: false };
}

/**
 * Probes one serial port for a Near-DAP board without mutating board mode.
 * 1) Sends a quick `BIN_CMD_PING` at `highBaudrate` in case the board is already in binary mode.
 * 2) Falls back to a single atomic `AT+E5STAT?` query at 115200 baud.
 *
 * @param {string} port
 * @param {{
 *   highBaudrate?: number,
 *   waitForWifi?: boolean,
 *   waitForSle?: boolean,
 *   binaryTimeoutMs?: number,
 *   atTimeoutMs?: number,
 *   clock?: any,
 *   portFactory?: (port: string, baud: number, opts?: any) => any
 * }} [options]
 */
async function probeNearDapPort(port, options = {}) {
    const cleanPort = normalizeSerialPortName(port);
    if (!cleanPort) return { ok: false, port: "", reason: "invalid_port" };

    const clock = { ...SYSTEM_CLOCK, ...options.clock };
    const nowMs = () => clock.monotonicMs?.() ?? clock.now();
    const isLinuxPort = cleanPort.startsWith("/");
    const highBaudrate = Number(options.highBaudrate) || DEFAULT_HIGH_BAUD;
    const binaryTimeoutMs = Number(options.binaryTimeoutMs) || DEFAULT_BINARY_PROBE_TIMEOUT_MS;
    const atTimeoutMs =
        Number(options.atTimeoutMs) || (isLinuxPort ? DEFAULT_LINUX_AT_PROBE_TIMEOUT_MS : DEFAULT_AT_PROBE_TIMEOUT_MS);
    const openPort =
        options.portFactory ||
        ((p, baud, opts) =>
            openSerialPort(p, baud, {
                ...opts,
                errorCode: "NEARDAP_IO",
                unsupportedCode: "NEARDAP_UNSUPPORTED_PLATFORM"
            }));

    let serial = null;
    try {
        serial = openPort(cleanPort, highBaudrate, { clock });
    } catch (error) {
        return { ok: false, port: cleanPort, reason: "open_failed", errorCode: error?.code || "" };
    }

    try {
        // Phase 1: check whether the board is already in binary mode at highBaudrate.
        serial.flushInput?.();
        await serial.write(encodeBinFrame(BIN_CMD_PING, 1));
        const parser = new BinFrameParser();
        const binDeadline = nowMs() + binaryTimeoutMs;
        while (nowMs() < binDeadline) {
            const chunk = await serial.readSome(512);
            if (!chunk || !chunk.length) continue;
            parser.push(chunk);
            let frame;
            while ((frame = parser.popFrame()) !== null) {
                if (
                    frame.msgType === BIN_CMD_PING &&
                    frame.flags === BIN_STATUS_OK &&
                    frame.payload.length >= BIN_STATUS_PAYLOAD_SIZE
                ) {
                    const status = parseBinStatus(frame.payload);
                    return {
                        ok: true,
                        port: cleanPort,
                        inBinary: true,
                        boardMode: status.boardMode,
                        sleLinkSide: status.sleLinkSide,
                        wifiSaved: status.wifiSaved,
                        linkState: status.linkState,
                        localMac: status.localMac,
                        peerMac: status.peerMac,
                        peerKnown: true,
                        peerPinned: status.peerPinned,
                        pinnedMac: status.pinnedMac || "",
                        txPhy: status.txPhy,
                        mcs: status.mcs,
                        connIntervalMs: status.connIntervalMs,
                        baudrate: status.baudrate,
                        streamSupported: status.streamSupported,
                        fwVersion: status.fwVersion || "",
                        gitSha: status.gitSha || "",
                        maxStreamVars: status.maxStreamVars || 0,
                        swdOwner: status.swdOwner || "NONE",
                        sleRssi: status.sleRssi ?? null,
                        features: status.features || 0,
                        wifiState: status.wifiState || "",
                        wifiIp: status.wifiIp || "",
                        wifiEndpoint: status.wifiEndpoint || "",
                        wifiRssi: status.wifiRssi ?? null,
                        wifiSsid: ""
                    };
                }
            }
        }

        // Phase 2: single atomic AT+E5STAT? at 115200 baud.
        // On Linux, CH340/CH341 tty open briefly pulses DTR/RTS (~300-450 ms until AT ready).
        await serial.setBaudrate(115200);
        serial.flushInput?.();
        const atDeadline = nowMs() + atTimeoutMs;
        const retrySliceMs = isLinuxPort ? Math.min(atTimeoutMs, LINUX_AT_RETRY_INTERVAL_MS) : atTimeoutMs;
        const maxAttempts = isLinuxPort ? Math.max(1, Math.ceil(atTimeoutMs / Math.max(20, retrySliceMs))) : 1;
        let stat = null;
        for (let attempt = 0; attempt < maxAttempts && !stat && nowMs() < atDeadline; attempt++) {
            const res = await queryAtStatOnce(serial, clock, atDeadline, retrySliceMs);
            if (res.stat) stat = res.stat;
        }
        if (!stat) return { ok: false, port: cleanPort, reason: "no_response" };

        // If waitForWifi is enabled and the board is actively joining Wi-Fi after a Linux CH340 reset,
        // wait on the same open handle instead of reopening the port and resetting the board again.
        const wifiPending = (s) =>
            s?.boardMode === "WIFI" &&
            (["JOINING", "DHCP", "RETRY"].includes(s.wifiState) || (s.wifiState === "OFF" && s.wifiSaved));
        if (options.waitForWifi && wifiPending(stat)) {
            const waitDeadline = nowMs() + WIFI_STARTUP_TIMEOUT_MS;
            while (wifiPending(stat) && nowMs() < waitDeadline) {
                await new Promise((resolve) => clock.schedule(resolve, WIFI_STARTUP_POLL_MS));
                if (nowMs() >= waitDeadline) break;
                const poll = await queryAtStatOnce(serial, clock, Math.min(waitDeadline, nowMs() + 250), 250).catch(
                    () => ({ stat: null })
                );
                if (!poll.stat) break;
                stat = poll.stat;
            }
        }
        // When requested (e.g. Linux CH340 cold-boot scan or plug-in), wait briefly on the open handle
        // for SLE auto-link to reach READY (~1.8 s after cold boot) instead of reporting transient OFF/SCAN.
        if (options.waitForSle === true && stat.boardMode === "SLE" && stat.linkState !== "READY") {
            const sleDeadline = nowMs() + 2400;
            while (stat.boardMode === "SLE" && stat.linkState !== "READY" && nowMs() < sleDeadline) {
                await new Promise((resolve) => clock.schedule(resolve, 250));
                if (nowMs() >= sleDeadline) break;
                const poll = await queryAtStatOnce(serial, clock, Math.min(sleDeadline, nowMs() + 250), 250).catch(
                    () => ({ stat: null })
                );
                if (!poll.stat) break;
                stat = poll.stat;
            }
        }

        return {
            ok: true,
            port: cleanPort,
            inBinary: false,
            ...stat,
            sleLinkSide: "NONE",
            txPhy: "",
            mcs: 0,
            connIntervalMs: 0,
            baudrate: highBaudrate,
            streamSupported: true,
            maxStreamVars: 0
        };
    } catch (error) {
        return { ok: false, port: cleanPort, reason: error?.code || "probe_failed" };
    } finally {
        await serial?.close?.().catch(() => {});
    }
}

function formatNearDapDevice(probe, candidate = {}) {
    const port = normalizeSerialPortName(probe.port || candidate.port);
    const boardMode = String(probe.boardMode || "IDLE").toUpperCase();
    const details = [port, boardMode].filter(Boolean).join(" · ");
    return {
        id: nearDapDeviceId(port),
        family: "near-dap",
        name: details ? `Near-DAP (${details})` : "Near-DAP",
        serial: probe.localMac || port,
        trustedSerial: probe.localMac || port,
        port,
        vid: candidate.vid || "",
        pid: candidate.pid || "",
        attachmentId: candidate.attachmentId || probe.attachmentId || "",
        boardMode,
        sleLinkSide: probe.sleLinkSide || "NONE",
        localMac: probe.localMac || "",
        peerMac: probe.peerMac || "",
        peerKnown: probe.peerKnown !== false,
        peerPinned: probe.peerPinned === true,
        pinnedMac: probe.pinnedMac || "",
        linkState: probe.linkState || "OFF",
        txPhy: probe.txPhy || "",
        inBinary: probe.inBinary === true,
        streamSupported: probe.streamSupported !== false,
        fwVersion: probe.fwVersion || "",
        gitSha: probe.gitSha || "",
        maxStreamVars: Number.isInteger(probe.maxStreamVars) ? probe.maxStreamVars : 0,
        swdOwner: probe.swdOwner || "NONE",
        sleRssi: typeof probe.sleRssi === "number" && probe.sleRssi < 0 ? probe.sleRssi : null,
        features: Number.isInteger(probe.features) ? probe.features : 0,
        wifiSaved: probe.wifiSaved === true,
        wifiIp: probe.wifiIp || "",
        wifiEndpoint: probe.wifiEndpoint || "",
        wifiState: probe.wifiState || "OFF",
        wifiRssi: typeof probe.wifiRssi === "number" && probe.wifiRssi < 0 ? probe.wifiRssi : null,
        wifiSsid: probe.wifiSsid || "",
        transportKind: "serial"
    };
}

function subnetBroadcastIpv4(address, netmask) {
    const ipParts = String(address || "")
        .split(".")
        .map((n) => Number.parseInt(n, 10));
    const maskParts = String(netmask || "")
        .split(".")
        .map((n) => Number.parseInt(n, 10));
    if (
        ipParts.length !== 4 ||
        maskParts.length !== 4 ||
        ipParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255) ||
        maskParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
    ) {
        return "";
    }
    return ipParts.map((octet, idx) => (octet | (~maskParts[idx] & 0xff)) & 0xff).join(".");
}

function collectLanIpv4Interfaces(networkInterfacesFn = os.networkInterfaces) {
    const seen = new Set();
    const result = [];
    const raw = networkInterfacesFn?.() || {};
    for (const entries of Object.values(raw)) {
        for (const entry of entries || []) {
            if (!entry || entry.internal) continue;
            const family = String(entry.family);
            if (family !== "IPv4" && family !== "4") continue;
            if (!net.isIPv4(entry.address) || seen.has(entry.address)) continue;
            seen.add(entry.address);
            const broadcast = subnetBroadcastIpv4(entry.address, entry.netmask);
            result.push({
                address: entry.address,
                broadcast: broadcast && broadcast !== "0.0.0.0" ? broadcast : ""
            });
        }
    }
    return result;
}

function collectLanBroadcastTargets(networkInterfacesFn = os.networkInterfaces) {
    const targets = new Set(["255.255.255.255"]);
    for (const iface of collectLanIpv4Interfaces(networkInterfacesFn)) {
        if (iface.broadcast) targets.add(iface.broadcast);
    }
    return [...targets];
}

/**
 * Verifies a single candidate Wi-Fi Near-DAP host via direct TCP STATUS_REQ (`Type=6`).
 * Returns a probe record only when the board replies live and confirms `boardMode === "WIFI"` and `READY`.
 *
 * @param {string} hostSpec
 * @param {{ timeoutMs?: number, clock?: typeof SYSTEM_CLOCK, socketFactory?: (opts: any) => any }} [options]
 */
async function probeNearDapWifiHost(hostSpec, options = {}) {
    let parsed;
    try {
        parsed = parseNearDapWifiHost(hostSpec);
    } catch {
        return null;
    }
    if (!parsed) return null;
    const timeoutMs = Math.max(100, Math.min(3000, Number(options.timeoutMs) || TCP_PROBE_DEFAULT_TIMEOUT_MS));
    const clock = options.clock || SYSTEM_CLOCK;
    const connectTcp = options.socketFactory || (({ host, port }) => net.createConnection({ host, port, family: 0 }));

    return new Promise((resolve) => {
        let socket;
        try {
            socket = connectTcp({ host: parsed.host, port: parsed.port });
        } catch {
            resolve(null);
            return;
        }
        const parser = new TcpDapFrameParser();
        let done = false;
        let timer = null;
        const finish = (value) => {
            if (done) return;
            done = true;
            if (timer !== null) clock.cancel(timer);
            try {
                socket.removeAllListeners?.();
                socket.destroy?.();
            } catch {}
            resolve(value);
        };
        timer = clock.schedule(() => finish(null), timeoutMs);
        socket.on("error", () => finish(null));
        socket.on("close", () => finish(null));
        socket.on("connect", () => {
            if (done) return;
            try {
                socket.setNoDelay?.(true);
                socket.write(encodeTcpDapPacket(Buffer.alloc(0), TCP_STATUS_REQ_TYPE));
            } catch {
                finish(null);
            }
        });
        socket.on("data", (chunk) => {
            if (done) return;
            parser.push(chunk);
            try {
                let frame;
                while ((frame = parser.popFrame()) !== null) {
                    if (frame.type !== TCP_STATUS_RSP_TYPE || frame.payload.length < BIN_STATUS_PAYLOAD_SIZE) continue;
                    const status = parseBinStatus(frame.payload);
                    if (status.boardMode !== "WIFI" || status.wifiState !== "READY" || !status.localMac) {
                        finish(null);
                        return;
                    }
                    const host = status.wifiIp || parsed.host;
                    const port = parsed.port || DEFAULT_WIFI_PORT;
                    const endpoint = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
                    finish({
                        mac: status.localMac,
                        host,
                        port,
                        rssi: status.wifiRssi ?? null,
                        channel: 0,
                        busy: status.swdOwner === "WIFI",
                        fwVersion: status.fwVersion || "",
                        state: "READY",
                        endpoint,
                        address: port === DEFAULT_WIFI_PORT ? host : endpoint,
                        source: "tcp"
                    });
                    return;
                }
            } catch {
                finish(null);
            }
        });
    });
}

function mergeWifiProbeRecord(byMac, item) {
    if (!item || !item.mac) return;
    const prev = byMac.get(item.mac);
    if (!prev) {
        byMac.set(item.mac, item);
        return;
    }
    const rssi = item.rssi !== null ? item.rssi : prev.rssi;
    const channel = item.channel || prev.channel || 0;
    const fwVersion = item.fwVersion || prev.fwVersion || "";
    const preferNew = item.source === "tcp" || (prev.rssi === null && item.rssi !== null);
    byMac.set(item.mac, {
        ...(preferNew ? prev : item),
        ...(preferNew ? item : prev),
        rssi,
        channel,
        fwVersion,
        busy: item.busy || prev.busy
    });
}

function runUdpAndMdnsDiscovery({ timeoutMs, port, clock, createSocket, networkInterfacesFn, onProbe }) {
    const ifaces = collectLanIpv4Interfaces(networkInterfacesFn);
    const mdnsQuery = encodeMdnsPtrQuery(MDNS_SERVICE_TYPE);
    const sockets = [];
    const timers = [];

    const bindPlans = ifaces.length
        ? ifaces.map((iface) => ({
              bindAddr: iface.address,
              broadcasts: [...new Set([iface.broadcast, "255.255.255.255"].filter(Boolean))]
          }))
        : [{ bindAddr: "", broadcasts: ["255.255.255.255"] }];

    const sendBurst = (sock, broadcasts) => {
        for (const addr of broadcasts) {
            try {
                sock.send(WIFI_DISCOVERY_REQUEST, 0, WIFI_DISCOVERY_REQUEST.length, port, addr);
            } catch {}
        }
        try {
            sock.send(mdnsQuery, 0, mdnsQuery.length, MDNS_PORT, MDNS_MULTICAST_ADDR);
        } catch {}
    };

    return new Promise((resolve) => {
        let finished = false;
        const finish = () => {
            if (finished) return;
            finished = true;
            for (const t of timers) clock.cancel(t);
            for (const s of sockets) {
                try {
                    s.close?.();
                } catch {}
            }
            resolve(undefined);
        };

        const attachSocket = (plan, allowFallback) => {
            let sock;
            try {
                sock = createSocket();
            } catch {
                return;
            }
            sockets.push(sock);
            sock.on("message", (msg, rinfo) => {
                if (finished) return;
                const udpParsed = parseWifiDiscoveryReply(msg, rinfo?.address || "");
                if (udpParsed) {
                    onProbe({ ...udpParsed, source: "udp" });
                    return;
                }
                const mdnsParsed = parseMdnsNearDapReply(msg, rinfo?.address || "");
                if (mdnsParsed) onProbe(mdnsParsed);
            });
            sock.on("error", () => {
                if (allowFallback && plan.bindAddr && !finished) {
                    attachSocket({ bindAddr: "", broadcasts: plan.broadcasts }, false);
                }
            });
            const onBound = () => {
                if (finished) return;
                try {
                    sock.setBroadcast?.(true);
                } catch {}
                sendBurst(sock, plan.broadcasts);
                if (timeoutMs >= 350) {
                    timers.push(
                        clock.schedule(
                            () => !finished && sendBurst(sock, plan.broadcasts),
                            Math.min(250, Math.floor(timeoutMs / 2))
                        )
                    );
                }
            };
            try {
                if (plan.bindAddr) sock.bind(0, plan.bindAddr, onBound);
                else sock.bind(0, onBound);
            } catch {
                if (allowFallback && plan.bindAddr) attachSocket({ bindAddr: "", broadcasts: plan.broadcasts }, false);
            }
        };

        for (const plan of bindPlans) attachSocket(plan, true);
        if (!sockets.length) {
            finish();
            return;
        }
        timers.push(clock.schedule(finish, timeoutMs));
    });
}

/**
 * Discovers READY Near-DAP Wi-Fi boards on the LAN using three parallel strategies:
 * 1) Per-NIC UDP 4441 directed subnet + global broadcast (`NEARDAP?1\n`) with staggered retry.
 * 2) Per-NIC mDNS `_neardap._tcp.local` PTR query (`224.0.0.251:5353`, unicast + multicast replies).
 * 3) Parallel direct TCP `STATUS_REQ` verification for hint hosts (works across routed subnets).
 *
 * @param {{
 *   timeoutMs?: number,
 *   port?: number,
 *   hintHosts?: Iterable<string>,
 *   clock?: typeof SYSTEM_CLOCK,
 *   dgramFactory?: () => any,
 *   socketFactory?: (opts: any) => any,
 *   tcpProbeFn?: (host: string, opts?: any) => Promise<any>,
 *   networkInterfacesFn?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
 * }} [options]
 */
async function discoverNearDapWifiProbes(options = {}) {
    const timeoutMs = Math.max(100, Math.min(5000, Number(options.timeoutMs) || 650));
    const port = Number(options.port) || WIFI_DISCOVERY_PORT;
    const clock = options.clock || SYSTEM_CLOCK;
    const createSocket = options.dgramFactory || (() => dgram.createSocket("udp4"));
    const tcpProbe = options.tcpProbeFn || probeNearDapWifiHost;

    const byMac = new Map();
    const udpTask = runUdpAndMdnsDiscovery({
        timeoutMs,
        port,
        clock,
        createSocket,
        networkInterfacesFn: options.networkInterfacesFn,
        onProbe: (probe) => mergeWifiProbeRecord(byMac, probe)
    });

    const uniqueHints = new Set();
    for (const raw of options.hintHosts || []) {
        try {
            const parsed = parseNearDapWifiHost(raw);
            if (parsed) uniqueHints.add(parsed.canonical);
        } catch {}
    }
    const tcpTasks = [...uniqueHints].map((hint) =>
        Promise.resolve(
            tcpProbe(hint, {
                timeoutMs: Math.max(timeoutMs, TCP_PROBE_HINT_TIMEOUT_MS),
                clock,
                socketFactory: options.socketFactory
            })
        )
            .then((probe) => mergeWifiProbeRecord(byMac, probe))
            .catch(() => {})
    );

    await Promise.all([udpTask, ...tcpTasks]);
    return [...byMac.values()].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999) || a.host.localeCompare(b.host));
}

/**
 * Passive best-effort listener on UDP 4441 for unsolicited `NEARDAP!1,...` READY announcements.
 * Never sends outbound packets and fails silently if another process owns the port.
 *
 * @param {{ onProbe: (probe: any) => void, port?: number, dgramFactory?: () => any }} options
 */
function createPassiveWifiAnnounceListener(options) {
    const onProbe = options?.onProbe;
    if (typeof onProbe !== "function") return { close() {} };
    const port = Number(options?.port) || WIFI_DISCOVERY_PORT;
    let sock = null;
    try {
        sock = options?.dgramFactory ? options.dgramFactory() : dgram.createSocket({ type: "udp4", reuseAddr: true });
        sock.on("message", (msg, rinfo) => {
            const parsed = parseWifiDiscoveryReply(msg, rinfo?.address || "");
            if (parsed) onProbe({ ...parsed, source: "announce" });
        });
        sock.on("error", () => {
            try {
                sock?.close?.();
            } catch {}
            sock = null;
        });
        sock.bind(port);
        sock.unref?.();
    } catch {
        try {
            sock?.close?.();
        } catch {}
        sock = null;
    }
    return {
        close() {
            if (!sock) return;
            try {
                sock.close?.();
            } catch {}
            sock = null;
        }
    };
}

class NearDapDiscovery {
    constructor(options = {}) {
        this.listCandidates = options.listCandidates || listCandidateSerialPorts;
        this.probePort = options.probePort || probeNearDapPort;
        this.now = options.now || Date.now;
        this.platform = options.platform || process.platform;
        this.negativeTtlMs = options.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
        /** @type {Map<string, { ok: boolean, device: any, attachmentKey: string, expiresAt: number }>} */
        this._cache = new Map();
        /** @type {Map<string, Promise<any>>} */
        this._inflight = new Map();
    }

    clearCache() {
        this._cache.clear();
    }

    /**
     * Records a freshly read board snapshot for an attached port without re-opening the serial port.
     */
    recordPort(port, device, attachmentKey = "") {
        const key = canonicalPortKey(port, this.platform);
        if (!key || !device) return;
        const prev = this._cache.get(key);
        this._cache.set(key, {
            ok: true,
            device,
            attachmentKey: attachmentKey || prev?.attachmentKey || "",
            expiresAt: Number.POSITIVE_INFINITY
        });
    }

    /**
     * Event-driven USB-serial discovery:
     * - Never re-opens an already-known attached port unless `force: true` or its OS attachment changed.
     * - Busy ports held by active sessions are never opened.
     * - Disappeared ports are dropped immediately.
     */
    async discover(options = {}) {
        const force = options.force === true;
        const skipProbing = options.skipProbing === true;
        const probeGeneric = options.probeGeneric !== false;
        const busySet = new Set();
        for (const p of options.busyPorts || []) {
            const key = canonicalPortKey(p, this.platform);
            if (key) busySet.add(key);
        }

        const rawCandidates = (await this.listCandidates({ platform: this.platform })) || [];
        const byPort = new Map();
        for (const item of rawCandidates) {
            const key = canonicalPortKey(item?.port, this.platform);
            if (key && !byPort.has(key)) byPort.set(key, item);
        }
        const configuredPorts = new Set();
        for (const extra of options.extraPorts || []) {
            const clean = normalizeSerialPortName(extra);
            if (!clean || clean.toLowerCase() === "auto") continue;
            const key = canonicalPortKey(clean, this.platform);
            if (key) configuredPorts.add(key);
            if (key && !byPort.has(key)) {
                byPort.set(key, {
                    port: clean,
                    id: nearDapDeviceId(clean),
                    instanceId: `configured:${key}`,
                    vid: "",
                    pid: "",
                    name: `Near-DAP (${clean})`,
                    attachmentId: `configured:${key}`
                });
            }
        }

        for (const cachedKey of [...this._cache.keys()]) {
            if (!byPort.has(cachedKey)) this._cache.delete(cachedKey);
        }

        const entries = [...byPort.entries()];
        const slots = new Array(entries.length).fill(null);
        const probeTasks = [];
        for (let index = 0; index < entries.length; index++) {
            const [portKey, candidate] = entries[index];
            const attachmentKey = `${portKey}|${candidate.instanceId || ""}|${candidate.attachmentId || ""}`;
            if (busySet.has(portKey)) {
                const cached = this._cache.get(portKey);
                const active = options.activeInfo || {};
                if (cached?.ok && cached.device) {
                    slots[index] = {
                        ...cached.device,
                        ...(active.boardMode ? { boardMode: active.boardMode } : {}),
                        ...(active.localMac ? { localMac: active.localMac } : {}),
                        ...(active.peerMac !== undefined ? { peerMac: active.peerMac } : {}),
                        ...(active.peerPinned !== undefined ? { peerPinned: active.peerPinned === true } : {}),
                        ...(active.pinnedMac !== undefined ? { pinnedMac: active.pinnedMac || "" } : {}),
                        ...(active.linkState ? { linkState: active.linkState } : {}),
                        ...(active.txPhy ? { txPhy: active.txPhy } : {}),
                        ...(active.fwVersion ? { fwVersion: active.fwVersion } : {}),
                        ...(active.gitSha ? { gitSha: active.gitSha } : {}),
                        ...(active.swdOwner ? { swdOwner: active.swdOwner } : {}),
                        ...(typeof active.sleRssi === "number" && active.sleRssi < 0
                            ? { sleRssi: active.sleRssi }
                            : {}),
                        ...(active.wifiState ? { wifiState: active.wifiState } : {}),
                        ...(active.wifiIp !== undefined ? { wifiIp: active.wifiIp } : {}),
                        ...(active.wifiEndpoint !== undefined ? { wifiEndpoint: active.wifiEndpoint } : {}),
                        ...(typeof active.wifiRssi === "number" && active.wifiRssi < 0
                            ? { wifiRssi: active.wifiRssi }
                            : {})
                    };
                } else {
                    slots[index] = formatNearDapDevice(
                        {
                            port: candidate.port,
                            boardMode: active.boardMode || "SLE",
                            localMac: active.localMac || "",
                            peerMac: active.peerMac || "",
                            peerPinned: active.peerPinned === true,
                            pinnedMac: active.pinnedMac || "",
                            linkState: active.linkState || "READY",
                            txPhy: active.txPhy || "",
                            fwVersion: active.fwVersion || "",
                            gitSha: active.gitSha || "",
                            maxStreamVars: active.maxStreamVars || 0,
                            swdOwner: active.swdOwner || "NONE",
                            sleRssi: active.sleRssi ?? null,
                            features: active.features || 0,
                            wifiSaved: active.wifiSaved === true,
                            wifiIp: active.wifiIp || "",
                            wifiEndpoint: active.wifiEndpoint || "",
                            wifiState: active.wifiState || "OFF",
                            wifiRssi: active.wifiRssi ?? null,
                            inBinary: true,
                            streamSupported: true
                        },
                        candidate
                    );
                }
                continue;
            }

            const now = this.now();
            const cached = this._cache.get(portKey);
            const sameAttachment = Boolean(cached && cached.attachmentKey === attachmentKey);
            if (!force && sameAttachment && (cached.ok || cached.expiresAt > now)) {
                if (cached.ok && cached.device) slots[index] = cached.device;
                continue;
            }
            if (skipProbing) {
                if (cached?.ok && cached.device) slots[index] = cached.device;
                continue;
            }
            if (
                !probeGeneric &&
                !configuredPorts.has(portKey) &&
                !isDedicatedNearDapCandidate(candidate) &&
                !(sameAttachment && cached?.ok && cached.device)
            ) {
                continue;
            }

            let pending = this._inflight.get(portKey);
            if (!pending) {
                const waitForSle = String(candidate.port || "").startsWith("/") && (force || !cached);
                pending = Promise.resolve(
                    this.probePort(candidate.port, {
                        highBaudrate: options.highBaudrate,
                        waitForWifi: force,
                        waitForSle
                    })
                ).finally(() => {
                    if (this._inflight.get(portKey) === pending) this._inflight.delete(portKey);
                });
                this._inflight.set(portKey, pending);
            }
            probeTasks.push(
                pending.then((probed) => {
                    const stampedAt = this.now();
                    if (probed?.ok) {
                        const device = formatNearDapDevice(probed, candidate);
                        this._cache.set(portKey, {
                            ok: true,
                            device,
                            attachmentKey,
                            expiresAt: Number.POSITIVE_INFINITY
                        });
                        slots[index] = device;
                    } else if (probed?.reason !== "open_failed" && probed?.reason !== "NEARDAP_BUSY") {
                        this._cache.set(portKey, {
                            ok: false,
                            device: null,
                            attachmentKey,
                            expiresAt: stampedAt + this.negativeTtlMs
                        });
                    }
                })
            );
        }
        if (probeTasks.length) await Promise.all(probeTasks);
        return slots.filter(Boolean);
    }
}

const defaultDiscovery = new NearDapDiscovery();

function discoverNearDapProbes(options = {}) {
    return defaultDiscovery.discover(options);
}

module.exports = {
    isDedicatedNearDapCandidate,
    NearDapDiscovery,
    KNOWN_UART_VID_PIDS,
    isNearDapSerialCandidate,
    extractComPort,
    canonicalPortKey,
    nearDapDeviceId,
    portFromNearDapDeviceId,
    listWindowsSerialCandidates,
    listLinuxSerialCandidates,
    listCandidateSerialPorts,
    probeNearDapPort,
    formatNearDapDevice,
    collectLanIpv4Interfaces,
    collectLanBroadcastTargets,
    probeNearDapWifiHost,
    discoverNearDapProbes,
    discoverNearDapWifiProbes,
    createPassiveWifiAnnounceListener,
    scanWifiNetworks,
    recordNearDapPortCache: (port, device, attachmentKey) => defaultDiscovery.recordPort(port, device, attachmentKey),
    resetNearDapDiscoveryCache: () => defaultDiscovery.clearCache()
};
