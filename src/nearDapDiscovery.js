"use strict";

const dgram = require("dgram");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { SYSTEM_CLOCK } = require("./samplingClock");
const {
    BIN_CMD_PING,
    BIN_STATUS_OK,
    BIN_STATUS_PAYLOAD_SIZE,
    DEFAULT_HIGH_BAUD,
    WIFI_DISCOVERY_PORT,
    WIFI_DISCOVERY_REQUEST,
    BinFrameParser,
    encodeBinFrame,
    parseAtPeerLine,
    parseAtVerLine,
    parseBinStatus,
    parseWifiDiscoveryReply
} = require("./nearDapProtocol");
const { loadKoffi, normalizeSerialPortName, openNearDapSerialPort } = require("./nearDapSerial");

const DEFAULT_BINARY_PROBE_TIMEOUT_MS = 90;
const DEFAULT_AT_PROBE_TIMEOUT_MS = 220;
const DEFAULT_LINUX_AT_PROBE_TIMEOUT_MS = 1200;
const LINUX_AT_RETRY_INTERVAL_MS = 200;
const EXTRA_AT_QUERY_MAX_TIMEOUT_MS = 250;
const DEFAULT_POSITIVE_TTL_MS = 25000;
const DEFAULT_NEGATIVE_TTL_MS = 300000;
const CM_GETIDLIST_FILTER_PRESENT = 0x100;
const CR_BUFFER_SMALL = 0x1a;
const MAX_WIN_LIST_CHARS = 512 * 1024;
const MAX_WIN_PROP_BYTES = 4096;

// Common USB-UART bridges used by E528H-WS63 Near-DAP boards (CH330N/CH340/CH343/CH9102/CP210x/FTDI/PL2303).
const KNOWN_UART_VID_PIDS = new Set([
    "1a86:7523",
    "1a86:7522",
    "1a86:5523",
    "1a86:55d2",
    "1a86:55d3",
    "1a86:55d4",
    "10c4:ea60",
    "10c4:ea70",
    "10c4:ea71",
    "0403:6001",
    "0403:6010",
    "0403:6014",
    "0403:6015",
    "067b:2303",
    "067b:23a3"
]);

const CANDIDATE_NAME_PATTERN = /near[- _]?dap|e528h|ws63|ch340|ch330|ch341|ch343|ch9102|cp210|usb[- ]?serial/i;
const DEDICATED_NEARDAP_NAME_PATTERN = /near[- _]?dap|e528h|ws63/i;

function propertyKey(guid, pid) {
    const bytes = Buffer.from(guid.replace(/-/g, ""), "hex");
    const key = Buffer.alloc(20);
    key.writeUInt32LE(bytes.readUInt32BE(0), 0);
    key.writeUInt16LE(bytes.readUInt16BE(4), 4);
    key.writeUInt16LE(bytes.readUInt16BE(6), 6);
    bytes.copy(key, 8, 8);
    key.writeUInt32LE(pid, 16);
    return key;
}

const WIN_PROP_FRIENDLY_NAME = propertyKey("a45c254e-df1c-4efd-8020-67d146a850e0", 14);
const WIN_PROP_DESCRIPTION = propertyKey("a45c254e-df1c-4efd-8020-67d146a850e0", 2);
const WIN_PROP_ARRIVAL = propertyKey("83da6326-97a6-4088-9453-a1923f573b29", 102);

let cachedCfgMgrApi = null;

function loadCfgMgrApi(loadDep = loadKoffi) {
    if (cachedCfgMgrApi) return cachedCfgMgrApi;
    const koffi = loadDep();
    const library = koffi.load("cfgmgr32.dll");
    const bind = (name, args) => library.func("__stdcall", name, "uint32_t", args);
    cachedCfgMgrApi = {
        listSize: bind("CM_Get_Device_ID_List_SizeW", ["void *", "str16", "uint32_t"]),
        list: bind("CM_Get_Device_ID_ListW", ["str16", "void *", "uint32_t", "uint32_t"]),
        locate: bind("CM_Locate_DevNodeW", ["void *", "str16", "uint32_t"]),
        property: bind("CM_Get_DevNode_PropertyW", ["uint32_t", "void *", "void *", "void *", "void *", "uint32_t"])
    };
    return cachedCfgMgrApi;
}

function isNearDapSerialCandidate({ vid = "", pid = "", name = "" } = {}) {
    const key = `${String(vid).toLowerCase()}:${String(pid).toLowerCase()}`;
    if (KNOWN_UART_VID_PIDS.has(key)) return true;
    return CANDIDATE_NAME_PATTERN.test(String(name || ""));
}

function isDedicatedNearDapCandidate(candidate = {}) {
    if (DEDICATED_NEARDAP_NAME_PATTERN.test(String(candidate.name || ""))) return true;
    return String(candidate.instanceId || "").startsWith("configured:");
}

function extractComPort(name) {
    const match = String(name || "").match(/\((COM\d+)\)/i);
    return match ? match[1].toUpperCase() : "";
}

function canonicalPortKey(port, platform = process.platform) {
    const clean = normalizeSerialPortName(port);
    if (!clean) return "";
    return platform === "win32" ? clean.toUpperCase() : clean;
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
    const native = options.api || loadCfgMgrApi(options.loadDep);
    const now = options.now || Date.now;
    const deadline = now() + (options.timeoutMs || 1500);
    const budget = () => {
        if (now() > deadline) throw new Error("Windows serial enumeration exceeded its time budget");
    };
    const num = Buffer.alloc(4);
    let ids = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        budget();
        if (native.listSize(num, null, CM_GETIDLIST_FILTER_PRESENT) !== 0) {
            throw new Error("Unable to size present PnP device list");
        }
        const chars = num.readUInt32LE(0);
        if (chars < 1 || chars > MAX_WIN_LIST_CHARS) {
            throw new Error("Present PnP device list exceeds size budget");
        }
        const buf = Buffer.alloc(chars * 2);
        const rc = native.list(null, buf, chars, CM_GETIDLIST_FILTER_PRESENT);
        if (rc === CR_BUFFER_SMALL) continue;
        if (rc !== 0) throw new Error("Unable to list present PnP devices");
        ids = buf.toString("utf16le").split("\0").filter(Boolean);
        break;
    }
    if (!ids || ids.length > 4096) return [];

    const readStringProp = (node, propKey) => {
        budget();
        const buf = Buffer.alloc(MAX_WIN_PROP_BYTES);
        const type = Buffer.alloc(4);
        const size = Buffer.alloc(4);
        size.writeUInt32LE(buf.length, 0);
        const rc = native.property(node, propKey, type, buf, size, 0);
        const bytes = size.readUInt32LE(0);
        if (rc !== 0 || type.readUInt32LE(0) !== 0x12 || bytes > buf.length || bytes % 2 !== 0) return "";
        return buf.toString("utf16le", 0, bytes).split("\0")[0];
    };

    const readArrivalId = (node) => {
        const buf = Buffer.alloc(8);
        const type = Buffer.alloc(4);
        const size = Buffer.alloc(4);
        size.writeUInt32LE(8, 0);
        if (
            native.property(node, WIN_PROP_ARRIVAL, type, buf, size, 0) === 0 &&
            type.readUInt32LE(0) === 0x10 &&
            size.readUInt32LE(0) === 8 &&
            buf.readBigUInt64LE(0) > 0n
        ) {
            return buf.readBigUInt64LE(0).toString();
        }
        return "";
    };

    const candidates = [];
    const seenPorts = new Set();
    for (const id of ids) {
        const match = id.match(/^USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})\\/i);
        if (!match) continue;
        budget();
        if (native.locate(num, id, 0) !== 0) continue;
        const node = num.readUInt32LE(0);
        const name = readStringProp(node, WIN_PROP_FRIENDLY_NAME) || readStringProp(node, WIN_PROP_DESCRIPTION);
        const port = extractComPort(name);
        if (!port) continue;
        const vid = match[1].toLowerCase();
        const pid = match[2].toLowerCase();
        if (!isNearDapSerialCandidate({ vid, pid, name })) continue;
        const key = port.toUpperCase();
        if (seenPorts.has(key)) continue;
        seenPorts.add(key);
        candidates.push({
            port,
            id: nearDapDeviceId(port),
            instanceId: id,
            vid,
            pid,
            name,
            attachmentId: readArrivalId(node)
        });
    }
    return candidates;
}

async function listLinuxSerialCandidates(options = {}) {
    const sysRoot = options.sysClassTty || "/sys/class/tty";
    const readdir = options.readdir || fs.readdir;
    const readFile = options.readFile || ((file) => fs.readFile(file, "utf8"));
    const realpath = options.realpath || ((target) => fs.realpath(target));
    let entries;
    try {
        entries = await readdir(sysRoot);
    } catch {
        return [];
    }
    const candidates = [];
    for (const entry of entries) {
        if (!/^tty(?:USB|ACM)\d+$/.test(entry)) continue;
        const rawDev = path.posix.join(sysRoot, entry, "device");
        let devBase = rawDev;
        try {
            devBase = await realpath(rawDev);
        } catch {
            // Fall back to direct path if sysfs symlink cannot be resolved.
        }
        const readAttr = async (rel) => {
            try {
                return String(await readFile(path.posix.join(devBase, rel))).trim();
            } catch {
                return "";
            }
        };
        const vid = ((await readAttr("../idVendor")) || (await readAttr("../../idVendor"))).toLowerCase();
        const pid = ((await readAttr("../idProduct")) || (await readAttr("../../idProduct"))).toLowerCase();
        const product = (await readAttr("../product")) || (await readAttr("../../product")) || entry;
        if (!isNearDapSerialCandidate({ vid, pid, name: product })) continue;
        const port = `/dev/${entry}`;
        candidates.push({
            port,
            id: nearDapDeviceId(port),
            instanceId: `linux:${entry}:${vid}:${pid}`,
            vid,
            pid,
            name: product,
            attachmentId: `${vid}:${pid}:${entry}`
        });
    }
    return candidates;
}

async function listCandidateSerialPorts(options = {}) {
    const platform = options.platform || process.platform;
    try {
        if (platform === "win32") return listWindowsSerialCandidates(options);
        if (platform === "linux") return await listLinuxSerialCandidates(options);
    } catch {
        return [];
    }
    return [];
}

/**
 * Parses a read-only `+E5ROLE:<savedMode>,<activeRole>,<linkState>,<localMac>,<peerMac>` line.
 * @param {string} line
 */
function parseAtRoleLine(line) {
    const text = String(line || "").trim();
    const idx = text.indexOf("+E5ROLE:");
    if (idx < 0) return null;
    const parts = text
        .slice(idx + "+E5ROLE:".length)
        .split(",")
        .map((part) => part.trim());
    if (parts.length < 5) return null;
    const [savedMode, activeRole, linkState, localMac, peerMac] = parts;
    if (!savedMode || !activeRole || !linkState) return null;
    return {
        savedMode: savedMode.toUpperCase(),
        activeRole: activeRole.toUpperCase(),
        linkState: linkState.toUpperCase(),
        localMac: /^[0-9A-Fa-f]{12}$/.test(localMac) ? localMac.toUpperCase() : "",
        peerMac: /^[0-9A-Fa-f]{12}$/.test(peerMac) ? peerMac.toUpperCase() : ""
    };
}

/**
 * Safely probes one serial port for a Near-DAP board without toggling DTR/RTS or mutating board mode.
 * 1) Sends a quick `BIN_CMD_STATUS` at `highBaudrate` in case the board is already in binary mode.
 * 2) Falls back to a read-only `AT+E5ROLE?` query at 115200 baud.
 *
 * @param {string} port
 * @param {{
 *   highBaudrate?: number,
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
    const openPort = options.portFactory || openNearDapSerialPort;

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
                        savedMode: status.savedMode,
                        activeRole: status.activeRole,
                        linkState: status.linkState,
                        localMac: status.localMac,
                        peerMac: status.peerMac,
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
                        wifiRssi: status.wifiRssi ?? null
                    };
                }
            }
        }

        // Phase 2: read-only AT+E5ROLE? query at 115200 baud (does not switch mode or reset target).
        // On Linux, opening a CH340/CH341 tty briefly asserts DTR/RTS before TIOCMBIC clears them,
        // which resets WS63 boards (~300-450 ms until AT ready); retry AT+E5ROLE? across the window.
        await serial.setBaudrate(115200);
        serial.flushInput?.();
        const atDeadline = nowMs() + atTimeoutMs;
        const retrySliceMs = isLinuxPort ? Math.min(atTimeoutMs, LINUX_AT_RETRY_INTERVAL_MS) : atTimeoutMs;
        const maxAttempts = isLinuxPort ? Math.max(1, Math.ceil(atTimeoutMs / Math.max(20, retrySliceMs))) : 1;
        let roleInfo = null;
        let roleDone = false;
        for (let attempt = 0; attempt < maxAttempts && !roleDone && nowMs() < atDeadline; attempt++) {
            await serial.write(Buffer.from("\r\nAT+E5ROLE?\r\n", "ascii"));
            const sliceDeadline = Math.min(atDeadline, nowMs() + retrySliceMs);
            while (nowMs() < atDeadline) {
                const limit = roleInfo ? atDeadline : sliceDeadline;
                const remaining = Math.round(limit - nowMs());
                if (remaining <= 0) break;
                const line = await serial.readLine(Math.max(10, remaining));
                if (line === null) break;
                const trimmed = String(line).trim();
                if (!roleInfo) {
                    const parsed = parseAtRoleLine(trimmed);
                    if (parsed) {
                        roleInfo = parsed;
                        continue;
                    }
                } else if (trimmed === "OK" || trimmed === "ERROR") {
                    roleDone = true;
                    break;
                }
            }
            if (roleInfo) break;
        }
        if (roleInfo) {
            let peerInfo = null;
            let verInfo = null;
            const extraTimeout = Math.min(atTimeoutMs, EXTRA_AT_QUERY_MAX_TIMEOUT_MS);
            const queryExtraAt = async (cmd, parser) => {
                await serial.write(Buffer.from(`${cmd}\r\n`, "ascii"));
                const deadline = nowMs() + extraTimeout;
                let value = null;
                let sawTerminator = false;
                while (nowMs() < deadline) {
                    const rem = Math.max(10, Math.round(deadline - nowMs()));
                    const line = await serial.readLine(rem);
                    if (line === null) break;
                    const trimmed = String(line).trim();
                    if (!trimmed) continue;
                    if (trimmed === "OK" || trimmed === "ERROR") {
                        sawTerminator = true;
                        break;
                    }
                    const parsed = parser(trimmed);
                    if (parsed) value = parsed;
                }
                return { value, responded: sawTerminator || value !== null };
            };
            if (roleDone) {
                const peerRes = await queryExtraAt("AT+E5PEER?", parseAtPeerLine).catch(() => ({
                    value: null,
                    responded: false
                }));
                peerInfo = peerRes.value;
                if (peerRes.responded) {
                    const verRes = await queryExtraAt("AT+E5VER?", parseAtVerLine).catch(() => ({
                        value: null,
                        responded: false
                    }));
                    verInfo = verRes.value;
                }
            }
            return {
                ok: true,
                port: cleanPort,
                inBinary: false,
                ...roleInfo,
                peerPinned: peerInfo?.pinned === true,
                pinnedMac: peerInfo?.peerMac || "",
                txPhy: "",
                mcs: 0,
                connIntervalMs: 0,
                baudrate: highBaudrate,
                streamSupported: true,
                fwVersion: verInfo?.fwVersion || "",
                gitSha: verInfo?.gitSha || "",
                maxStreamVars: verInfo?.maxStreamVars || 0,
                swdOwner: verInfo?.swdOwner || "NONE",
                sleRssi: verInfo?.sleRssi ?? null,
                features: verInfo?.features || 0,
                wifiState: verInfo?.wifiState || "",
                wifiRssi: verInfo?.wifiRssi ?? null
            };
        }
        return { ok: false, port: cleanPort, reason: "no_response" };
    } catch (error) {
        return { ok: false, port: cleanPort, reason: error?.code || "probe_failed" };
    } finally {
        await serial?.close?.().catch(() => {});
    }
}

function formatNearDapDevice(probe, candidate = {}) {
    const port = normalizeSerialPortName(probe.port || candidate.port);
    const linkBadge = probe.txPhy
        ? `SLE ${probe.txPhy}`
        : probe.linkState && probe.linkState !== "IDLE"
          ? `SLE ${probe.linkState}`
          : "";
    const details = [port, linkBadge].filter(Boolean).join(" · ");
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
        localMac: probe.localMac || "",
        peerMac: probe.peerMac || "",
        peerPinned: probe.peerPinned === true,
        pinnedMac: probe.pinnedMac || "",
        linkState: probe.linkState || "",
        activeRole: probe.activeRole || "",
        txPhy: probe.txPhy || "",
        inBinary: probe.inBinary === true,
        streamSupported: probe.streamSupported !== false,
        fwVersion: probe.fwVersion || "",
        gitSha: probe.gitSha || "",
        maxStreamVars: Number.isInteger(probe.maxStreamVars) ? probe.maxStreamVars : 0,
        swdOwner: probe.swdOwner || "NONE",
        sleRssi: typeof probe.sleRssi === "number" && probe.sleRssi < 0 ? probe.sleRssi : null,
        features: Number.isInteger(probe.features) ? probe.features : 0,
        wifiState: probe.wifiState || "",
        wifiRssi: typeof probe.wifiRssi === "number" && probe.wifiRssi < 0 ? probe.wifiRssi : null,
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

function collectLanBroadcastTargets(networkInterfacesFn = os.networkInterfaces) {
    const targets = new Set(["255.255.255.255"]);
    const raw = networkInterfacesFn?.() || {};
    for (const entries of Object.values(raw)) {
        for (const entry of entries || []) {
            if (!entry || entry.internal) continue;
            const family = String(entry.family);
            if (family !== "IPv4" && family !== "4") continue;
            const bcast = subnetBroadcastIpv4(entry.address, entry.netmask);
            if (bcast && bcast !== "0.0.0.0") targets.add(bcast);
        }
    }
    return [...targets];
}

/**
 * Discovers Near-DAP Wi-Fi boards on the local LAN via UDP port 4441 (`NEARDAP?1\n`).
 * Firmware only answers probes from its configured allowlisted PC IPv4.
 * @param {{
 *   timeoutMs?: number,
 *   port?: number,
 *   clock?: typeof SYSTEM_CLOCK,
 *   dgramFactory?: () => any,
 *   networkInterfacesFn?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
 * }} [options]
 */
async function discoverNearDapWifiProbes(options = {}) {
    const timeoutMs = Math.max(100, Math.min(5000, Number(options.timeoutMs) || 600));
    const port = Number(options.port) || WIFI_DISCOVERY_PORT;
    const clock = options.clock || SYSTEM_CLOCK;
    const createSocket = options.dgramFactory || (() => dgram.createSocket("udp4"));
    const targets = collectLanBroadcastTargets(options.networkInterfacesFn);

    return new Promise((resolve) => {
        const byMac = new Map();
        let socket;
        try {
            socket = createSocket();
        } catch {
            resolve([]);
            return;
        }
        let finished = false;
        let timer = null;
        const finish = () => {
            if (finished) return;
            finished = true;
            if (timer !== null) clock.cancel(timer);
            try {
                socket.close?.();
            } catch {}
            const list = [...byMac.values()].sort(
                (a, b) => (b.rssi ?? -999) - (a.rssi ?? -999) || a.host.localeCompare(b.host)
            );
            resolve(list);
        };

        socket.on("message", (msg, rinfo) => {
            const parsed = parseWifiDiscoveryReply(msg, rinfo?.address || "");
            if (!parsed) return;
            const prev = byMac.get(parsed.mac);
            if (!prev || (parsed.rssi ?? -999) > (prev.rssi ?? -999)) {
                byMac.set(parsed.mac, parsed);
            }
        });
        socket.on("error", () => finish());
        socket.bind(0, () => {
            if (finished) return;
            try {
                socket.setBroadcast?.(true);
            } catch {}
            for (const addr of targets) {
                try {
                    socket.send(WIFI_DISCOVERY_REQUEST, 0, WIFI_DISCOVERY_REQUEST.length, port, addr);
                } catch {}
            }
            timer = clock.schedule(finish, timeoutMs);
        });
    });
}

class NearDapDiscovery {
    constructor(options = {}) {
        this.listCandidates = options.listCandidates || listCandidateSerialPorts;
        this.probePort = options.probePort || probeNearDapPort;
        this.now = options.now || Date.now;
        this.platform = options.platform || process.platform;
        this.positiveTtlMs = options.positiveTtlMs ?? DEFAULT_POSITIVE_TTL_MS;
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
     * Discovers connected Near-DAP boards on USB-serial ports using attachment-keyed caching.
     * Busy ports held by active sessions are never opened and retain their last known/active entry.
     *
     * @param {{
     *   force?: boolean,
     *   highBaudrate?: number,
     *   busyPorts?: Iterable<string>,
     *   extraPorts?: Iterable<string>,
     *   skipProbing?: boolean,
     *   probeGeneric?: boolean,
     *   activeInfo?: Record<string, any> | null
     * }} [options]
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
        for (const extra of options.extraPorts || []) {
            const clean = normalizeSerialPortName(extra);
            if (!clean || clean.toLowerCase() === "auto") continue;
            const key = canonicalPortKey(clean, this.platform);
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

        // Drop cache entries for ports that are no longer present.
        for (const cachedKey of [...this._cache.keys()]) {
            if (!byPort.has(cachedKey)) this._cache.delete(cachedKey);
        }

        const results = [];
        for (const [portKey, candidate] of byPort.entries()) {
            const attachmentKey = `${portKey}|${candidate.instanceId || ""}|${candidate.attachmentId || ""}`;
            if (busySet.has(portKey)) {
                const cached = this._cache.get(portKey);
                const active = options.activeInfo || {};
                if (cached?.ok && cached.device) {
                    results.push({
                        ...cached.device,
                        ...(active.localMac ? { localMac: active.localMac } : {}),
                        ...(active.peerMac ? { peerMac: active.peerMac } : {}),
                        ...(active.peerPinned !== undefined ? { peerPinned: active.peerPinned === true } : {}),
                        ...(active.pinnedMac !== undefined ? { pinnedMac: active.pinnedMac || "" } : {}),
                        ...(active.txPhy ? { txPhy: active.txPhy } : {}),
                        ...(active.fwVersion ? { fwVersion: active.fwVersion } : {}),
                        ...(active.gitSha ? { gitSha: active.gitSha } : {}),
                        ...(active.swdOwner ? { swdOwner: active.swdOwner } : {}),
                        ...(typeof active.sleRssi === "number" && active.sleRssi < 0
                            ? { sleRssi: active.sleRssi }
                            : {}),
                        ...(active.wifiState ? { wifiState: active.wifiState } : {}),
                        ...(typeof active.wifiRssi === "number" && active.wifiRssi < 0
                            ? { wifiRssi: active.wifiRssi }
                            : {})
                    });
                } else {
                    results.push(
                        formatNearDapDevice(
                            {
                                port: candidate.port,
                                localMac: active.localMac || "",
                                peerMac: active.peerMac || "",
                                peerPinned: active.peerPinned === true,
                                pinnedMac: active.pinnedMac || "",
                                linkState: active.linkState || "ACTIVE",
                                txPhy: active.txPhy || "",
                                activeRole: active.activeRole || "HOST",
                                fwVersion: active.fwVersion || "",
                                gitSha: active.gitSha || "",
                                maxStreamVars: active.maxStreamVars || 0,
                                swdOwner: active.swdOwner || "NONE",
                                sleRssi: active.sleRssi ?? null,
                                features: active.features || 0,
                                wifiState: active.wifiState || "",
                                wifiRssi: active.wifiRssi ?? null,
                                inBinary: true,
                                streamSupported: true
                            },
                            candidate
                        )
                    );
                }
                continue;
            }

            const now = this.now();
            const cached = this._cache.get(portKey);
            if (!force && cached && cached.attachmentKey === attachmentKey && cached.expiresAt > now) {
                if (cached.ok && cached.device) results.push(cached.device);
                continue;
            }
            if (skipProbing) {
                if (cached?.ok && cached.device) results.push(cached.device);
                continue;
            }
            if (!probeGeneric && !isDedicatedNearDapCandidate(candidate) && !(cached?.ok && cached.device)) {
                continue;
            }

            let pending = this._inflight.get(portKey);
            if (!pending) {
                pending = Promise.resolve(
                    this.probePort(candidate.port, { highBaudrate: options.highBaudrate })
                ).finally(() => {
                    if (this._inflight.get(portKey) === pending) this._inflight.delete(portKey);
                });
                this._inflight.set(portKey, pending);
            }
            const probed = await pending;
            const stampedAt = this.now();
            if (probed?.ok) {
                const device = formatNearDapDevice(probed, candidate);
                this._cache.set(portKey, {
                    ok: true,
                    device,
                    attachmentKey,
                    expiresAt: stampedAt + this.positiveTtlMs
                });
                results.push(device);
            } else if (probed?.reason !== "open_failed" && probed?.reason !== "NEARDAP_BUSY") {
                this._cache.set(portKey, {
                    ok: false,
                    device: null,
                    attachmentKey,
                    expiresAt: stampedAt + this.negativeTtlMs
                });
            }
        }
        return results;
    }
}

const defaultDiscovery = new NearDapDiscovery();

function discoverNearDapProbes(options = {}) {
    return defaultDiscovery.discover(options);
}

module.exports = {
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
    parseAtRoleLine,
    probeNearDapPort,
    formatNearDapDevice,
    discoverNearDapProbes,
    discoverNearDapWifiProbes,
    resetNearDapDiscoveryCache: () => defaultDiscovery.clearCache()
};
