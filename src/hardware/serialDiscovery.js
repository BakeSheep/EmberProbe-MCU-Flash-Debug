"use strict";

const fs = require("fs/promises");
const path = require("path");
const { loadKoffi, normalizeSerialPortName } = require("./serialTransport");

const CM_GETIDLIST_FILTER_PRESENT = 0x100;
const CR_BUFFER_SMALL = 0x1a;
const MAX_WIN_LIST_CHARS = 512 * 1024;
const MAX_WIN_PROP_BYTES = 4096;

// Common USB-UART bridges (CH330N/CH340/CH343/CH9102/CP210x/FTDI/PL2303).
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

const DEFAULT_UART_NAME_PATTERN = /ch340|ch330|ch341|ch343|ch9102|cp210|usb[- ]?serial/i;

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

function isKnownUartCandidate({ vid = "", pid = "", name = "" } = {}) {
    const key = `${String(vid).toLowerCase()}:${String(pid).toLowerCase()}`;
    if (KNOWN_UART_VID_PIDS.has(key)) return true;
    return DEFAULT_UART_NAME_PATTERN.test(String(name || ""));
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

function listWindowsSerialCandidates(options = {}) {
    const native = options.api || loadCfgMgrApi(options.loadDep);
    const matchCandidate = options.matchCandidate || isKnownUartCandidate;
    const deviceIdForPort = options.deviceIdForPort || ((port) => `serial:${port}`);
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
    if (!ids || ids.length > 4096) throw new Error("Incomplete Windows serial inventory");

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
        if (!matchCandidate({ vid, pid, name })) continue;
        const key = port.toUpperCase();
        if (seenPorts.has(key)) continue;
        seenPorts.add(key);
        candidates.push({
            port,
            id: deviceIdForPort(port),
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
    const matchCandidate = options.matchCandidate || isKnownUartCandidate;
    const deviceIdForPort = options.deviceIdForPort || ((port) => `serial:${port}`);
    const entries = await readdir(sysRoot);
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
        // The kernel can immediately reuse ttyUSB1 for another adapter of the same model.
        const devnum = (await readAttr("../devnum")) || (await readAttr("../../devnum"));
        const attachmentId = devnum ? devBase + ":" + devnum : "";
        const port = `/dev/${entry}`;
        if (options.attachmentsOnly) {
            candidates.push({ port, attachmentId });
            continue;
        }
        const vid = ((await readAttr("../idVendor")) || (await readAttr("../../idVendor"))).toLowerCase();
        const pid = ((await readAttr("../idProduct")) || (await readAttr("../../idProduct"))).toLowerCase();
        const product = (await readAttr("../product")) || (await readAttr("../../product")) || entry;
        if (!matchCandidate({ vid, pid, name: product })) continue;
        candidates.push({
            port,
            id: deviceIdForPort(port),
            instanceId: `linux:${entry}:${vid}:${pid}`,
            vid,
            pid,
            name: product,
            attachmentId
        });
    }
    return candidates;
}

// A failed inventory cannot prove removal. No handles to the serial devices are opened.
async function listSerialAttachments(options = {}) {
    const platform = options.platform || process.platform;
    try {
        if (platform === "linux") return await listLinuxSerialCandidates({ ...options, attachmentsOnly: true });
        if (platform === "win32") {
            const rows = listWindowsSerialCandidates({ ...options, matchCandidate: () => true });
            return rows.map(({ port, attachmentId }) => ({ port, attachmentId }));
        }
    } catch {
        return undefined;
    }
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

module.exports = {
    KNOWN_UART_VID_PIDS,
    isKnownUartCandidate,
    extractComPort,
    canonicalPortKey,
    listWindowsSerialCandidates,
    listLinuxSerialCandidates,
    listSerialAttachments,
    listCandidateSerialPorts
};
