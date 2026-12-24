"use strict";

const execFileAsync = require("util").promisify(require("child_process").execFile);
const path = require("path");
const { loadKoffi } = require("./serialTransport");
const { decodeOutput } = require("../toolOutput");
const { SYSTEM_CLOCK } = require("../samplingClock");

const ERROR_SUCCESS = 0;
const ERROR_ACCESS_DENIED = 5;
const WLAN_CLIENT_VERSION = 2;
const DOT11_BSS_TYPE_ANY = 3;
const DOT11_SSID_MAX_LENGTH = 32;
const DOT11_SSID_SIZE = 36;
const WLAN_INTF_OPCODE_CURRENT_CONNECTION = 7;
const WLAN_INTERFACE_STATE_CONNECTED = 1;
const WLAN_LIST_HEADER_SIZE = 8;
const WLAN_INTERFACE_INFO_SIZE = 532;
const WLAN_INTERFACE_STATE_OFFSET = 528;
const WLAN_BSS_ENTRY_SIZE = 360;
const WLAN_BSS_LINK_QUALITY_OFFSET = 60;
const WLAN_BSS_CENTER_FREQ_OFFSET = 92;
const WLAN_CONN_ATTR_MIN_SIZE = 556;
const WLAN_CONN_ATTR_SSID_OFFSET = 520;
const MAX_WLAN_INTERFACES = 64;
const MAX_BSS_ITEMS = 1024;
const MAX_WLAN_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_WLAN_SCAN_WAIT_MS = 1200;
const MAX_WLAN_SCAN_ATTEMPTS = 3;
const BAND_24_MIN_KHZ = 2412000;
const BAND_24_MAX_KHZ = 2484000;
const CHANNEL_LINE_RE = /^\s*(?:Channel|频道|頻道|信道|チャネル|채널|Kanal|Canal|Канал)\s*:\s*(\d+)\s*$/im;
const LOCATION_DENIED_RE = /location permission|error 5\b|access is denied|位置权限|错误\s*5\b|拒绝访问/i;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

/** @type {any} */
let cachedWlanApi = null;

function loadWlanApi(loadDep = loadKoffi) {
    if (loadDep === loadKoffi && cachedWlanApi) return cachedWlanApi;
    const koffi = loadDep();
    const library = koffi.load("wlanapi.dll");
    const outPtr = koffi.out(koffi.pointer("void *"));
    const api = {
        openHandle: library.func("__stdcall", "WlanOpenHandle", "uint32_t", ["uint32_t", "void *", "void *", outPtr]),
        closeHandle: library.func("__stdcall", "WlanCloseHandle", "uint32_t", ["void *", "void *"]),
        enumInterfaces: library.func("__stdcall", "WlanEnumInterfaces", "uint32_t", ["void *", "void *", outPtr]),
        scan: library.func("__stdcall", "WlanScan", "uint32_t", ["void *", "void *", "void *", "void *", "void *"]),
        getNetworkBssList: library.func("__stdcall", "WlanGetNetworkBssList", "uint32_t", [
            "void *",
            "void *",
            "void *",
            "int32_t",
            "int32_t",
            "void *",
            outPtr
        ]),
        queryInterface: library.func("__stdcall", "WlanQueryInterface", "uint32_t", [
            "void *",
            "void *",
            "int32_t",
            "void *",
            "void *",
            outPtr,
            "void *"
        ]),
        freeMemory: library.func("__stdcall", "WlanFreeMemory", "void", ["void *"]),
        readBytes: (ptr, length) => Buffer.from(koffi.decode(ptr, "uint8_t", length))
    };
    if (loadDep === loadKoffi) cachedWlanApi = api;
    return api;
}

/**
 * @param {string} file
 * @param {string[]} args
 * @param {string} [platform]
 * @returns {Promise<Buffer>}
 */
async function runWifiScan(file, args, platform = process.platform) {
    /** @type {import("child_process").ExecFileOptionsWithBufferEncoding} */
    const options = {
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 512 * 1024,
        encoding: "buffer"
    };
    if (platform !== "win32") options.env = { ...process.env, LC_ALL: "C.UTF-8" };
    const { stdout } = await execFileAsync(file, args, options);
    return stdout;
}

function decodeDot11Ssid(buf, offset) {
    if (offset + DOT11_SSID_SIZE > buf.length) return "";
    const len = buf.readUInt32LE(offset);
    if (len === 0 || len > DOT11_SSID_MAX_LENGTH) return "";
    return UTF8_DECODER.decode(buf.subarray(offset + 4, offset + 4 + len));
}

function readWlanInterfaces(api, listPtr) {
    const header = api.readBytes(listPtr, WLAN_LIST_HEADER_SIZE);
    if (header.length < WLAN_LIST_HEADER_SIZE) return [];
    const count = header.readUInt32LE(0);
    if (count === 0 || count > MAX_WLAN_INTERFACES) return [];
    const byteLength = WLAN_LIST_HEADER_SIZE + count * WLAN_INTERFACE_INFO_SIZE;
    const buf = api.readBytes(listPtr, byteLength);
    if (buf.length < byteLength) return [];
    const interfaces = [];
    for (let i = 0; i < count; i++) {
        const offset = WLAN_LIST_HEADER_SIZE + i * WLAN_INTERFACE_INFO_SIZE;
        interfaces.push({
            guid: Buffer.from(buf.subarray(offset, offset + 16)),
            state: buf.readInt32LE(offset + WLAN_INTERFACE_STATE_OFFSET)
        });
    }
    return interfaces;
}

function readConnectedSsid(api, handle, iface) {
    if (iface.state !== WLAN_INTERFACE_STATE_CONNECTED) return { ssid: "", accessDenied: false };
    const dataSizeBuf = Buffer.alloc(4);
    const dataOut = [null];
    try {
        const status = api.queryInterface(
            handle,
            iface.guid,
            WLAN_INTF_OPCODE_CURRENT_CONNECTION,
            null,
            dataSizeBuf,
            dataOut,
            null
        );
        if (status === ERROR_ACCESS_DENIED) return { ssid: "", accessDenied: true };
        const dataSize = dataSizeBuf.readUInt32LE(0);
        if (status !== ERROR_SUCCESS || !dataOut[0] || dataSize < WLAN_CONN_ATTR_MIN_SIZE) {
            return { ssid: "", accessDenied: false };
        }
        const buf = api.readBytes(dataOut[0], WLAN_CONN_ATTR_MIN_SIZE);
        if (buf.length < WLAN_CONN_ATTR_MIN_SIZE || buf.readUInt32LE(0) !== WLAN_INTERFACE_STATE_CONNECTED) {
            return { ssid: "", accessDenied: false };
        }
        return { ssid: decodeDot11Ssid(buf, WLAN_CONN_ATTR_SSID_OFFSET), accessDenied: false };
    } finally {
        if (dataOut[0]) api.freeMemory(dataOut[0]);
    }
}

function readWlanBssEntries(api, bssPtr, connectedSsid, add) {
    const header = api.readBytes(bssPtr, WLAN_LIST_HEADER_SIZE);
    if (header.length < WLAN_LIST_HEADER_SIZE) return;
    const totalSize = header.readUInt32LE(0);
    const count = header.readUInt32LE(4);
    const fixedBytes = WLAN_LIST_HEADER_SIZE + count * WLAN_BSS_ENTRY_SIZE;
    if (count === 0 || count > MAX_BSS_ITEMS || totalSize > MAX_WLAN_BUFFER_BYTES || totalSize < fixedBytes) return;
    const buf = api.readBytes(bssPtr, fixedBytes);
    if (buf.length < fixedBytes) return;
    for (let i = 0; i < count; i++) {
        const offset = WLAN_LIST_HEADER_SIZE + i * WLAN_BSS_ENTRY_SIZE;
        const freqKhz = buf.readUInt32LE(offset + WLAN_BSS_CENTER_FREQ_OFFSET);
        if (freqKhz < BAND_24_MIN_KHZ || freqKhz > BAND_24_MAX_KHZ) continue;
        const quality = buf.readUInt32LE(offset + WLAN_BSS_LINK_QUALITY_OFFSET);
        const ssid = decodeDot11Ssid(buf, offset);
        if (ssid) add(ssid, quality, Boolean(connectedSsid && ssid === connectedSsid));
    }
}

function waitMs(clock, ms) {
    return new Promise((resolve) => clock.schedule(resolve, ms));
}

async function scanViaWlanApi({ api, clock, scanWaitMs, add, hasNetworks }) {
    const negotiated = Buffer.alloc(4);
    const handleOut = [null];
    const openStatus = api.openHandle(WLAN_CLIENT_VERSION, null, negotiated, handleOut);
    if (openStatus !== ERROR_SUCCESS || !handleOut[0]) {
        return { accessDenied: openStatus === ERROR_ACCESS_DENIED, failed: true };
    }
    const handle = handleOut[0];
    let accessDenied = false;
    let failed = false;
    try {
        const listOut = [null];
        let interfaces = [];
        try {
            const enumStatus = api.enumInterfaces(handle, null, listOut);
            if (enumStatus === ERROR_ACCESS_DENIED) return { accessDenied: true, failed: true };
            if (enumStatus !== ERROR_SUCCESS || !listOut[0]) return { accessDenied: false, failed: true };
            interfaces = readWlanInterfaces(api, listOut[0]);
        } finally {
            if (listOut[0]) api.freeMemory(listOut[0]);
        }
        if (!interfaces.length) return { accessDenied: false, failed: false };

        let scanRequested = false;
        for (const iface of interfaces) {
            const scanStatus = api.scan(handle, iface.guid, null, null, null);
            if (scanStatus === ERROR_ACCESS_DENIED) accessDenied = true;
            else if (scanStatus === ERROR_SUCCESS) scanRequested = true;
        }

        const attempts = scanRequested && scanWaitMs > 0 && !accessDenied ? MAX_WLAN_SCAN_ATTEMPTS : 1;
        for (let attempt = 0; attempt < attempts; attempt++) {
            if (scanRequested && scanWaitMs > 0 && !accessDenied) await waitMs(clock, scanWaitMs);
            for (const iface of interfaces) {
                const { ssid: connectedSsid, accessDenied: connDenied } = readConnectedSsid(api, handle, iface);
                if (connDenied) accessDenied = true;
                const bssOut = [null];
                try {
                    const bssStatus = api.getNetworkBssList(
                        handle,
                        iface.guid,
                        null,
                        DOT11_BSS_TYPE_ANY,
                        0,
                        null,
                        bssOut
                    );
                    if (bssStatus === ERROR_ACCESS_DENIED) accessDenied = true;
                    else if (bssStatus !== ERROR_SUCCESS) failed = true;
                    else if (bssOut[0]) readWlanBssEntries(api, bssOut[0], connectedSsid, add);
                } finally {
                    if (bssOut[0]) api.freeMemory(bssOut[0]);
                }
            }
            if (hasNetworks() || accessDenied) break;
        }
        return { accessDenied, failed };
    } finally {
        api.closeHandle(handle, null);
    }
}

async function scanViaNetsh({ platform, run, add, locale }) {
    const netsh = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "netsh.exe");
    try {
        const raw = await run(netsh, ["wlan", "show", "networks", "mode=bssid"], platform);
        const output = decodeOutput(raw, { platform, locale });
        if (LOCATION_DENIED_RE.test(output)) return { accessDenied: true };
        for (const group of output.split(/^[ \t]*SSID \d+\s*:\x20?/m).slice(1)) {
            const [ssid, ...radios] = group.split(/^[ \t]*BSSID \d+\s*:/m);
            for (const radio of radios) {
                const channel = Number(CHANNEL_LINE_RE.exec(radio)?.[1]);
                const band = /:\s*([\d.,]+)\s*GHz/im.exec(radio)?.[1];
                const signal = /:\s*(\d{1,3})\s*%/.exec(radio);
                if (signal && channel >= 1 && channel <= 14 && (!band || band.replace(",", ".") === "2.4")) {
                    add(ssid.split(/\r?\n/, 1)[0], +signal[1]);
                }
            }
        }
        return { accessDenied: false };
    } catch (err) {
        const error = /** @type {any} */ (err);
        const text = `${decodeOutput(error?.stdout, { platform, locale })}\n${decodeOutput(error?.stderr, { platform, locale })}`;
        return { accessDenied: LOCATION_DENIED_RE.test(text) };
    }
}

/**
 * Scans nearby 2.4 GHz Wi-Fi networks using the extension host's OS radio APIs
 * (Linux `nmcli`, or Windows `wlanapi.dll` via koffi with `netsh wlan` fallback).
 * Returns an empty array if unavailable.
 * @param {{
 *   platform?: string,
 *   locale?: string,
 *   run?: (file: string, args: string[], platform?: string) => Promise<string | Buffer>,
 *   wlanApi?: any,
 *   loadDep?: () => any,
 *   clock?: { schedule: (fn: () => void, ms: number) => any },
 *   scanWaitMs?: number,
 *   onFailure?: (reason: "location_denied") => void
 * }} [options]
 * @returns {Promise<Array<{ ssid: string, signal: number, connected: boolean }>>}
 */
async function scanWifiNetworks({
    platform = process.platform,
    locale,
    run,
    wlanApi,
    loadDep = loadKoffi,
    clock = SYSTEM_CLOCK,
    scanWaitMs = DEFAULT_WLAN_SCAN_WAIT_MS,
    onFailure
} = {}) {
    const networks = new Map();
    function add(ssid, signal, connected = false) {
        if (
            !ssid ||
            Array.from(ssid).some((c) => c < " " || c === "\x7f" || c === "\uFFFD") ||
            Buffer.byteLength(ssid) > DOT11_SSID_MAX_LENGTH ||
            !(signal >= 0 && signal <= 100)
        )
            return;
        const previous = networks.get(ssid);
        networks.set(ssid, {
            ssid,
            signal: Math.max(signal, previous?.signal || 0),
            connected: connected || !!previous?.connected
        });
    }

    try {
        if (platform === "linux") {
            const runner = run || runWifiScan;
            // Keep SSID last so colons and backslashes remain literal, including leading/trailing spaces.
            const raw = await runner(
                "nmcli",
                ["-t", "-e", "no", "-f", "IN-USE,FREQ,SIGNAL,SSID", "device", "wifi", "list", "--rescan", "yes"],
                platform
            );
            const output = decodeOutput(raw, { platform });
            for (const line of output.split(/\r?\n/)) {
                const row = /^([ *]?):(\d+) MHz:(\d{1,3}):(.*)$/.exec(line);
                if (row && +row[2] >= 2412 && +row[2] <= 2484) add(row[4], +row[3], row[1] === "*");
            }
        } else if (platform === "win32") {
            let accessDenied = false;
            let shouldFallback = Boolean(run && !wlanApi);
            if (!shouldFallback) {
                try {
                    const api = wlanApi || loadWlanApi(loadDep);
                    const result = await scanViaWlanApi({
                        api,
                        clock,
                        scanWaitMs,
                        add,
                        hasNetworks: () => networks.size > 0
                    });
                    accessDenied = result.accessDenied;
                    shouldFallback = networks.size === 0 && (result.accessDenied || result.failed);
                } catch {
                    shouldFallback = true;
                }
            }
            if (shouldFallback) {
                const netshResult = await scanViaNetsh({ platform, locale, run: run || runWifiScan, add });
                accessDenied = accessDenied || netshResult.accessDenied;
            }
            if (networks.size === 0 && accessDenied) onFailure?.("location_denied");
        }
    } catch {
        // Missing utilities, disabled radios and permission failures still allow manual entry.
        return [];
    }
    return [...networks.values()].sort((a, b) => Number(b.connected) - Number(a.connected) || b.signal - a.signal);
}

module.exports = { scanWifiNetworks };
