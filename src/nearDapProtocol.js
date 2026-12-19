"use strict";

const net = require("net");
const {
    TCP_SIGNATURE,
    TCP_REQ_TYPE,
    TCP_RSP_TYPE,
    encodeTcpDapPacket,
    TcpDapFrameParser: GenericTcpDapFrameParser
} = require("./hardware/cmsisDapTcpBridge");

// Near-DAP v4 high-speed binary UART, symmetric SLE autonomous streaming, mDNS, and CMSIS-DAP TCP framing protocol.

const BIN_PROTO_VERSION = 4;
const BIN_MAGIC_0 = 0xa5;
const BIN_MAGIC_1 = 0x5a;
const BIN_MAGIC = Buffer.from([BIN_MAGIC_0, BIN_MAGIC_1]);
const BIN_HEADER_SIZE = 8;
const BIN_CRC_SIZE = 2;
const BIN_STATUS_PAYLOAD_SIZE = 58;

const BIN_CMD_PING = 0x01;
const BIN_CMD_DAP_WIRED = 0x02;
const BIN_CMD_DAP_SLE = 0x03;
const BIN_CMD_SET_MODE = 0x12; // 0x04 was the ambiguous pre-v4 role command.
const BIN_CMD_EXIT_BIN = 0x05;
const BIN_CMD_SET_PEER = 0x06;
const BIN_CMD_SET_INTV = 0x07;
const BIN_CMD_STREAM_CTRL_SLE = 0x08;
const BIN_CMD_STREAM_CTRL_WIRED = 0x09;
const BIN_CMD_STREAM_DATA = 0x0a;
const BIN_CMD_STREAM_HOST_CTRL = 0x0b;
const BIN_CMD_NEW_SESSION = 0x0c;
const BIN_CMD_TRANSFER_ABORT = 0x0d;
const BIN_CMD_SCAN = 0x0e;
const BIN_CMD_IDENTIFY = 0x0f;
const BIN_CMD_REBOOT = 0x10;

const BIN_SESSION_FLAG_WIRED = 0x01;
const BIN_SESSION_FLAG_SLE_RX_DMA = 0x02;
const BIN_SESSION_PROFILE_DEFAULT = 0;
const BIN_SESSION_PROFILE_FLASH = 1;
const BIN_SESSION_PROFILE_DEBUG_RTT = 2;
const BIN_SESSION_PROFILE_STREAM = 3;
const BIN_SCAN_ENTRY_SIZE = 18;

const FW_FEAT_NRESET = 1 << 0;
const FW_FEAT_TIMESTAMP = 1 << 1;
const FW_FEAT_ATOMIC_CMD = 1 << 2;
const FW_FEAT_STREAM_MEM_OP = 1 << 3;
const FW_FEAT_WIFI_SAVE_DISC = 1 << 4;
const FW_FEAT_BIN_SELF_RECOVERY = 1 << 5;
const FW_FEAT_WIRED_SESSION_PAUSE = 1 << 6;
const FW_FEAT_HIGH_RATE_STOP_SAFE = 1 << 7;
const FW_FEAT_STREAM_MEM_BATCH = 1 << 8;
const FW_FEAT_SLE_RX_DMA = 1 << 9;
const FW_FEAT_SLE_RX_DMA_ACTIVE = 1 << 10;
const FW_FEAT_SESSION_PROFILE = 1 << 11;
const FW_FEAT_STREAM_AUTO_RATE = 1 << 12;
const FW_FEAT_WIFI_STATUS_FRAME = 1 << 13;
const FW_FEAT_MODE_SELECT = 1 << 14;
const FW_FEAT_SYMMETRIC_SLE = 1 << 15;

const BIN_MODE_IDLE = 0;
const BIN_MODE_WIRED = 1;
const BIN_MODE_SLE = 2;
const BIN_MODE_WIFI = 3;
const BIN_MODE_UNPAIR = 4;

const BIN_STATUS_OK = 0x00;
const BIN_STATUS_SLE_LINK = 0x01;
const BIN_STATUS_PARAM_ERR = 0x02;
const BIN_STATUS_CRC_ERR = 0x03;
const BIN_STATUS_UNKNOWN_CMD = 0x04;
const BIN_STATUS_BUSY = 0x05;

const DAP_HID_PACKET_SIZE = 64;
const DAP_PACKET_SIZE = 1024;
const DAP_DEFAULT_PACKET_COUNT = 6;
const DEFAULT_AT_BAUD = 115200;
const DEFAULT_HIGH_BAUD = 2000000;
const DEFAULT_SLE_INTERVAL = 32; // 4.00 ms (32 * 0.125 ms) - optimal for 1200 B unidirectional SLE 4M batch streaming

const BIN_STREAM_MAX_PAYLOAD = 1452;
const BIN_STREAM_DEFAULT_BATCH_BYTES = 1200;
const BIN_HOST_CTRL_GET_STATS = 0;
const BIN_HOST_CTRL_SET_SINK_ONLY = 1;
const BIN_HOST_CTRL_RESET_STATS = 2;
const BIN_HOST_CTRL_SET_RATE_POLICY = 3;
const BIN_HOST_CTRL_SET_FLASH_FREEZE = 4;
const BIN_HOST_STATS_PAYLOAD_SIZE = 48;

const STREAM_PROTO_VERSION = 1;
const STREAM_SUBCMD_START = 0x01;
const STREAM_SUBCMD_STOP = 0x02;
const STREAM_SUBCMD_STATS = 0x03;
const STREAM_SUBCMD_MEM_OP = 0x04;
const STREAM_SUBCMD_MEM_OP_BATCH = 0x05;

const STREAM_MEM_OP_READ = 0;
const STREAM_MEM_OP_WRITE = 1;
const STREAM_MEM_OP_EXPECT = 2;
const STREAM_MEM_OP_REQ_SIZE = 12;
const STREAM_MEM_OP_RSP_SIZE = 12;
const STREAM_MEM_BATCH_MAX_OPS = 64;
const STREAM_MEM_BATCH_REQ_HDR_SIZE = 4;
const STREAM_MEM_BATCH_ENTRY_SIZE = 10;
const STREAM_MEM_BATCH_RSP_HDR_SIZE = 4;

const STREAM_FLAG_DELTA_TS = 1 << 0;
const STREAM_FLAG_AUTO_ATTACH = 1 << 1;
const STREAM_FLAG_KEEP_CONNECTED = 1 << 2;
const STREAM_FLAG_SYNTHETIC = 1 << 3;
const STREAM_FLAG_SKIP_SWD_ERR = 1 << 4;
const STREAM_FLAG_AUTO_MAX_RATE = 1 << 5;
const STREAM_FLAG_ISOLATE_FAULT = 1 << 6;

const STREAM_VAR_FLAG_DP_REG = 1 << 0;

const STREAM_BATCH_FLAG_DELTA_TS = 1 << 0;
const STREAM_BATCH_FLAG_FINAL = 1 << 1;
const STREAM_BATCH_FLAG_OVERRUN = 1 << 2;
const STREAM_BATCH_FLAG_SWD_ERR = 1 << 3;
const STREAM_BATCH_FLAG_RING_DROP = 1 << 4;
const STREAM_BATCH_FLAG_FAULT_ISOLATED = 1 << 5;
const STREAM_BATCH_FLAG_FAULT_MASK = 1 << 6;

const STREAM_STATUS_OK = 0;
const STREAM_STATUS_PARAM_ERR = 1;
const STREAM_STATUS_SWD_FAIL = 2;
const STREAM_STATUS_BUSY = 3;
const STREAM_STATUS_TIMER_FAIL = 4;
const STREAM_STATUS_STOP_TIMEOUT = 5;
const STREAM_STATUS_UNAVAILABLE = 6;
const STREAM_STATUS_VALUE_MISMATCH = 7;

const STREAM_MAX_VARS = 48;
const STREAM_MAX_RATE_HZ = 100000;
const STREAM_MIN_KEEPALIVE_MS = 500;
const STREAM_START_RSP_SIZE = 32;
const STREAM_STATS_RSP_SIZE = 64;
const STREAM_BATCH_HDR_SIZE = 24;

const TCP_STREAM_CTRL_REQ_TYPE = 3;
const TCP_STREAM_CTRL_RSP_TYPE = 4;
const TCP_STREAM_DATA_TYPE = 5;
const TCP_STATUS_REQ_TYPE = 6;
const TCP_STATUS_RSP_TYPE = 7;
const DEFAULT_WIFI_PORT = 4441;
const WIFI_DISCOVERY_PORT = 4441;
const WIFI_DISCOVERY_REQUEST = Buffer.from("NEARDAP?1\n", "ascii");
const MDNS_MULTICAST_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;
const MDNS_SERVICE_TYPE = "_neardap._tcp.local";

const BOARD_MODES = Object.freeze({ 0: "IDLE", 1: "WIRED", 2: "SLE", 3: "WIFI" });
const BOARD_MODE_VALUES = Object.freeze({ IDLE: 0, WIRED: 1, SLE: 2, WIFI: 3 });
const SLE_LINK_SIDES = Object.freeze({ 0: "NONE", 1: "INITIATOR", 2: "RESPONDER" });
const BIN_LINK_STATES = Object.freeze({
    0: "OFF",
    1: "IDLE",
    2: "ADV",
    3: "SCAN",
    4: "CONN",
    5: "READY",
    6: "CONNECTING"
});
const BIN_PHY_NAMES = Object.freeze({ 0: "1M", 1: "2M", 2: "4M" });
const SWD_OWNER_NAMES = Object.freeze({ 0: "NONE", 1: "UART", 2: "SLE", 3: "WIFI" });
const WIFI_STATE_NAMES = Object.freeze({
    0: "OFF",
    1: "JOINING",
    2: "DHCP",
    3: "READY",
    4: "RETRY",
    5: "UNAVAILABLE"
});

const AT_MODE_RE = /^\+E5MODE:(IDLE|WIRED|SLE|WIFI)$/;
const AT_PEER_RE = /^\+E5PEER:(ANY|[0-9A-F]{12})$/;
const AT_SCAN_ENTRY_RE = /^\+E5SCAN:([0-9A-F]{12}),(-?\d+),(ANY|[0-9A-F]{12}),(\d+)$/;
const AT_WIFI_RE = /^\+E5WIFI:([A-Z]+),(\d+\.\d+\.\d+\.\d+),(\d+)$/;
const AT_WIFI_INFO_RE = /^\+E5WIFIINFO:([A-Z0-9_]+),(-?\d+),(\d+),(\d+\.\d+\.\d+\.\d+),([01]),(\d+),([01])$/;
const AT_VER_RE =
    /^\+E5VER:([^,]+),(\d+),(\d+),(\d+),([A-Z]+),(-?\d+),([0-9A-Fa-f]+)(?:,([A-Z]+),(-?\d+),([0-9A-Za-z._-]*))?$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

// Precomputed CRC-16/CCITT-FALSE lookup table (poly 0x1021, init 0xFFFF).
const CRC16_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
    let crc = i << 8;
    for (let bit = 0; bit < 8; bit++) {
        crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    CRC16_TABLE[i] = crc;
}

/**
 * Computes CRC-16/CCITT-FALSE over a slice of a Buffer or Uint8Array.
 * @param {Uint8Array} data
 * @param {number} [start]
 * @param {number} [end]
 */
function crc16Ccitt(data, start = 0, end = data.length) {
    let crc = 0xffff;
    for (let i = start; i < end; i++) {
        crc = ((crc << 8) & 0xffff) ^ CRC16_TABLE[((crc >> 8) ^ data[i]) & 0xff];
    }
    return crc;
}

/**
 * Encodes a single Near-DAP binary UART frame.
 * @param {number} msgType
 * @param {number} seq
 * @param {Uint8Array | Buffer} [payload]
 * @param {number} [flags]
 * @param {number} [maxPayload]
 */
function encodeBinFrame(msgType, seq, payload = Buffer.alloc(0), flags = 0, maxPayload = DAP_PACKET_SIZE) {
    const bodyPayload = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
    if (bodyPayload.length > maxPayload) {
        throw Object.assign(new Error(`Binary frame payload too large: ${bodyPayload.length} > ${maxPayload}`), {
            code: "NEARDAP_PROTOCOL"
        });
    }
    const frame = Buffer.allocUnsafe(BIN_HEADER_SIZE + bodyPayload.length + BIN_CRC_SIZE);
    frame[0] = BIN_MAGIC_0;
    frame[1] = BIN_MAGIC_1;
    frame[2] = msgType & 0xff;
    frame[3] = flags & 0xff;
    frame.writeUInt16LE(seq & 0xffff, 4);
    frame.writeUInt16LE(bodyPayload.length, 6);
    if (bodyPayload.length) bodyPayload.copy(frame, BIN_HEADER_SIZE);
    const crc = crc16Ccitt(frame, 2, BIN_HEADER_SIZE + bodyPayload.length);
    frame.writeUInt16LE(crc, BIN_HEADER_SIZE + bodyPayload.length);
    return frame;
}

/**
 * Stateful streaming parser for Near-DAP binary UART frames.
 * Skips stray ASCII boot/SDK log lines and resynchronizes on CRC errors.
 */
class BinFrameParser {
    /**
     * @param {{ maxPayload?: number, onCrcFail?: (msgType: number, seq: number) => void }} [options]
     */
    constructor(options = {}) {
        this.maxPayload = options.maxPayload ?? BIN_STREAM_MAX_PAYLOAD;
        this.onCrcFail = options.onCrcFail || null;
        this._chunks = [];
        this._length = 0;
        this._buf = Buffer.alloc(0);
    }

    get bufferedBytes() {
        return this._buf.length + this._length;
    }

    clear() {
        this._chunks = [];
        this._length = 0;
        this._buf = Buffer.alloc(0);
    }

    /** @param {Buffer | Uint8Array} chunk */
    push(chunk) {
        if (!chunk || !chunk.length) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        this._chunks.push(buf);
        this._length += buf.length;
    }

    _compact() {
        if (!this._chunks.length) return;
        if (!this._buf.length && this._chunks.length === 1) {
            this._buf = this._chunks[0];
        } else {
            this._buf = this._buf.length ? Buffer.concat([this._buf, ...this._chunks]) : Buffer.concat(this._chunks);
        }
        this._chunks = [];
        this._length = 0;
    }

    /**
     * Inspects a partial frame header when the UART stream goes idle, so truncated frames can trigger fast retry.
     */
    peekIncompleteHeader() {
        this._compact();
        if (this._buf.length < BIN_HEADER_SIZE) return null;
        if (this._buf[0] !== BIN_MAGIC_0 || this._buf[1] !== BIN_MAGIC_1) return null;
        const msgType = this._buf[2];
        const flags = this._buf[3];
        const seq = this._buf.readUInt16LE(4);
        const payloadLen = this._buf.readUInt16LE(6);
        if (payloadLen > this.maxPayload) return null;
        return { msgType, flags, seq, payloadLen };
    }

    /**
     * Extracts the next CRC-verified binary frame, or returns null when more bytes are required.
     * @returns {{ msgType: number, flags: number, seq: number, payload: Buffer } | null}
     */
    popFrame() {
        this._compact();
        let buf = this._buf;
        let offset = 0;
        while (offset < buf.length) {
            const pos = buf.indexOf(BIN_MAGIC, offset);
            if (pos < 0) {
                this._buf =
                    buf.length > offset && buf[buf.length - 1] === BIN_MAGIC_0
                        ? buf.subarray(buf.length - 1)
                        : Buffer.alloc(0);
                return null;
            }
            offset = pos;
            if (buf.length - offset < BIN_HEADER_SIZE + BIN_CRC_SIZE) {
                this._buf = offset > 0 ? Buffer.from(buf.subarray(offset)) : buf;
                return null;
            }
            const msgType = buf[offset + 2];
            const flags = buf[offset + 3];
            const seq = buf.readUInt16LE(offset + 4);
            const payloadLen = buf.readUInt16LE(offset + 6);
            if (payloadLen > this.maxPayload) {
                offset += 1;
                continue;
            }
            const frameLen = BIN_HEADER_SIZE + payloadLen + BIN_CRC_SIZE;
            if (buf.length - offset < frameLen) {
                this._buf = offset > 0 ? Buffer.from(buf.subarray(offset)) : buf;
                return null;
            }
            const crcOff = offset + BIN_HEADER_SIZE + payloadLen;
            const rxCrc = buf.readUInt16LE(crcOff);
            const calcCrc = crc16Ccitt(buf, offset + 2, crcOff);
            if (rxCrc !== calcCrc) {
                this.onCrcFail?.(msgType, seq);
                offset += 1;
                continue;
            }
            let payload;
            if (payloadLen > 0) {
                // Use an unpooled exact-size ArrayBuffer so zero-copy sample views don't pin/clone Node's 8 KiB slab.
                payload = Buffer.allocUnsafeSlow(payloadLen);
                buf.copy(payload, 0, offset + BIN_HEADER_SIZE, crcOff);
            } else {
                payload = Buffer.alloc(0);
            }
            const nextOff = offset + frameLen;
            this._buf = nextOff < buf.length ? buf.subarray(nextOff) : Buffer.alloc(0);
            return { msgType, flags, seq, payload };
        }
        this._buf = Buffer.alloc(0);
        return null;
    }
}

/** @param {Buffer} payload */
function parseBinStatus(payload) {
    if (!payload || payload.length < BIN_STATUS_PAYLOAD_SIZE) {
        if (payload && payload.length >= 29 && payload[0] < BIN_PROTO_VERSION) {
            throw Object.assign(
                new Error(
                    `Near-DAP firmware protocol v${payload[0]} is unsupported; upgrade firmware to v0.4.0+ (protocol v${BIN_PROTO_VERSION})`
                ),
                {
                    code: "NEARDAP_FIRMWARE_UPGRADE_REQUIRED",
                    i18nKey: "err.NEARDAP_FIRMWARE_UPGRADE_REQUIRED",
                    protoVer: payload[0]
                }
            );
        }
        throw Object.assign(
            new Error(`Short Near-DAP status payload: ${payload?.length || 0} < ${BIN_STATUS_PAYLOAD_SIZE}`),
            {
                code: "NEARDAP_PROTOCOL"
            }
        );
    }
    const protoVer = payload[0];
    if (protoVer < BIN_PROTO_VERSION) {
        throw Object.assign(
            new Error(
                `Near-DAP firmware protocol v${protoVer} is unsupported; upgrade firmware to v0.4.0+ (protocol v${BIN_PROTO_VERSION})`
            ),
            {
                code: "NEARDAP_FIRMWARE_UPGRADE_REQUIRED",
                i18nKey: "err.NEARDAP_FIRMWARE_UPGRADE_REQUIRED",
                protoVer
            }
        );
    }
    const flags = payload[1];
    const packetSize = payload.readUInt16LE(2);
    const baudrate = payload.readUInt32LE(4);
    const boardModeCode = payload[8];
    const sideAndWifi = payload[9];
    const linkState = payload[10];
    const txPhy = payload[11];
    const mcs = payload[12];
    const connInterval = payload.readUInt16LE(13);
    const mtuSize = payload.readUInt16LE(15);
    const localMac = payload.subarray(17, 23).toString("hex").toUpperCase();
    const rawPeerMac = payload.subarray(23, 29).toString("hex").toUpperCase();
    const peerMac = rawPeerMac !== "000000000000" ? rawPeerMac : "";
    const peerPinned = (flags & 0x08) !== 0;
    const rawPinned = peerPinned ? payload.subarray(29, 35).toString("hex").toUpperCase() : "";
    const pinnedMac = rawPinned && rawPinned !== "000000000000" ? rawPinned : "";
    const fwMajor = payload[35];
    const fwMinor = payload[36];
    const fwPatch = payload[37];
    const fwVersion = fwMajor || fwMinor || fwPatch ? `${fwMajor}.${fwMinor}.${fwPatch}` : "";
    const maxStreamVars = payload[38];
    const swdOwner = SWD_OWNER_NAMES[payload[39]] || "NONE";
    const rawSleRssi = payload.readInt8(40);
    const sleRssi = rawSleRssi < 0 ? rawSleRssi : null;
    const features = payload.readUInt16LE(41);
    const wifiState = WIFI_STATE_NAMES[payload[43]] || "OFF";
    const rawWifiRssi = payload.readInt8(44);
    const wifiRssi = rawWifiRssi < 0 ? rawWifiRssi : null;
    const gitSha = payload.subarray(45, 53).toString("ascii").replace(/\0+$/, "").trim();
    const recommendedPipeline = Math.max(1, payload[53]);
    const hasWifiIp = (payload[54] | payload[55] | payload[56] | payload[57]) !== 0;
    const wifiIp = hasWifiIp ? `${payload[54]}.${payload[55]}.${payload[56]}.${payload[57]}` : "";
    const wifiEndpoint = wifiState === "READY" && wifiIp ? `${wifiIp}:${DEFAULT_WIFI_PORT}` : "";
    const boardMode = BOARD_MODES[boardModeCode] || "IDLE";
    const sleLinkSide = SLE_LINK_SIDES[sideAndWifi & 0x03] || "NONE";
    const wifiSaved = (sideAndWifi & 0x04) !== 0;
    const linkReady = (flags & 0x04) !== 0;
    return {
        protoVer,
        flags,
        sleEnabled: (flags & 0x01) !== 0,
        connected: (flags & 0x02) !== 0,
        linkReady,
        peerPinned,
        advertising: (flags & 0x10) !== 0,
        scanning: (flags & 0x20) !== 0,
        pipelined: (flags & 0x40) !== 0,
        streamSupported: (flags & 0x80) !== 0,
        packetSize,
        baudrate,
        boardMode,
        sleLinkSide,
        wifiSaved,
        linkState: BIN_LINK_STATES[linkState] || String(linkState),
        txPhy: BIN_PHY_NAMES[txPhy] || `PHY${txPhy}`,
        mcs,
        connInterval,
        connIntervalMs: connInterval * 0.125,
        mtuSize,
        localMac,
        peerMac,
        pinnedMac,
        fwVersion,
        gitSha,
        maxStreamVars,
        swdOwner,
        sleRssi,
        features,
        wifiState,
        wifiRssi,
        wifiIp,
        wifiEndpoint,
        recommendedPipeline
    };
}

/**
 * Decodes a BIN_CMD_SCAN (0x0E) response payload.
 * @param {Buffer} payload
 */
function parseBinScanResponse(payload) {
    if (!payload || payload.length < 2) {
        throw Object.assign(new Error(`Short Near-DAP scan response: ${payload?.length || 0} < 2`), {
            code: "NEARDAP_PROTOCOL"
        });
    }
    const count = payload[0];
    const active = payload[1] !== 0;
    const expectedLen = 2 + count * BIN_SCAN_ENTRY_SIZE;
    if (payload.length < expectedLen) {
        throw Object.assign(new Error(`Truncated Near-DAP scan response: ${payload.length} < ${expectedLen}`), {
            code: "NEARDAP_PROTOCOL"
        });
    }
    const targets = [];
    for (let i = 0; i < count; i++) {
        const off = 2 + i * BIN_SCAN_ENTRY_SIZE;
        const mac = payload
            .subarray(off, off + 6)
            .toString("hex")
            .toUpperCase();
        const rssi = payload.readInt8(off + 6);
        const peerPinned = payload[off + 7] !== 0;
        const rawPinned = peerPinned
            ? payload
                  .subarray(off + 8, off + 14)
                  .toString("hex")
                  .toUpperCase()
            : "";
        const pinnedTo = rawPinned && rawPinned !== "000000000000" ? rawPinned : "";
        const ageMs = payload.readUInt32LE(off + 14);
        targets.push({ mac, rssi, pinnedTo, ageMs });
    }
    targets.sort((a, b) => b.rssi - a.rssi || a.ageMs - b.ageMs);
    return { active, targets };
}

/**
 * Returns the exact logical byte length of a CMSIS-DAP request packet.
 * @param {Uint8Array | Buffer} packet
 * @param {number} [maxSize]
 */
function dapCommandLength(packet, maxSize = DAP_PACKET_SIZE) {
    const n = packet?.length || 0;
    if (n === 0) return 0;
    const cmd = packet[0];
    if (cmd === 0x00 || cmd === 0x02 || cmd === 0x13) return Math.min(n, 2);
    if (cmd === 0x03 || cmd === 0x07 || cmd === 0x0a) return 1;
    if (cmd === 0x01 || cmd === 0x09) return Math.min(n, 3);
    if (cmd === 0x11) return Math.min(n, 5);
    if (cmd === 0x04 || cmd === 0x08) return Math.min(n, 6);
    if (cmd === 0x10) return Math.min(n, 7);
    if (cmd === 0x12) {
        if (n < 2) return n;
        const bits = packet[1];
        const dataBytes = bits === 0 ? 32 : Math.ceil(bits / 8);
        return Math.min(n, 2 + dataBytes);
    }
    if (cmd === 0x05) {
        if (n < 3) return n;
        const count = packet[2];
        let idx = 3;
        for (let i = 0; i < count; i++) {
            if (idx >= n) return n;
            const op = packet[idx++];
            if ((op & 0x02) === 0 || (op & 0x10) !== 0) idx += 4;
        }
        return Math.min(n, idx);
    }
    if (cmd === 0x06) {
        if (n < 5) return n;
        const count = packet[2] | (packet[3] << 8);
        const op = packet[4];
        if ((op & 0x02) !== 0) return 5;
        return Math.min(n, 5 + 4 * count);
    }
    if (cmd === 0x1d) {
        if (n < 2) return n;
        const count = packet[1];
        let idx = 2;
        for (let i = 0; i < count; i++) {
            if (idx >= n) return n;
            const op = packet[idx++];
            const clk = op & 0x3f;
            const dataBytes = clk === 0 ? 8 : Math.ceil(clk / 8);
            if ((op & 0x80) === 0) idx += dataBytes;
        }
        return Math.min(n, idx);
    }
    if (cmd === 0x7f) {
        if (n < 2) return n;
        const count = packet[1];
        let idx = 2;
        for (let i = 0; i < count; i++) {
            if (idx >= n) return n;
            const subLen = dapCommandLength(packet.subarray(idx), Math.max(0, maxSize - idx));
            if (subLen <= 0) return n;
            idx += subLen;
        }
        return Math.min(n, idx);
    }
    return Math.min(n, maxSize);
}

/**
 * Encodes a WS63 autonomous streaming STREAM_START request payload.
 * @param {Array<{ addr: number, size: number, isDpReg?: boolean }>} variables
 * @param {number} sampleRateHz
 * @param {{ swdClockHz?: number, flags?: number, maxBatchBytes?: number, maxFlushMs?: number, apIndex?: number, cswBase?: number, keepaliveMs?: number }} [options]
 */
function encodeStreamStartReq(variables, sampleRateHz, options = {}) {
    if (!Array.isArray(variables) || variables.length < 1 || variables.length > STREAM_MAX_VARS) {
        throw Object.assign(new Error(`Near-DAP stream requires 1..${STREAM_MAX_VARS} variables`), {
            code: "NEARDAP_INVALID_ARG"
        });
    }
    const flags = (options.flags ?? STREAM_FLAG_AUTO_ATTACH) & 0xff;
    const autoMaxRate = (flags & STREAM_FLAG_AUTO_MAX_RATE) !== 0;
    const rate = Math.round(Number(sampleRateHz));
    if (!Number.isInteger(rate) || (!autoMaxRate && rate < 1) || rate < 0 || rate > STREAM_MAX_RATE_HZ) {
        throw Object.assign(new Error(`Near-DAP sample rate must be 1..${STREAM_MAX_RATE_HZ} Hz`), {
            code: "NEARDAP_INVALID_ARG"
        });
    }
    const maxBatchBytes = options.maxBatchBytes ?? BIN_STREAM_DEFAULT_BATCH_BYTES;
    if (!Number.isInteger(maxBatchBytes) || maxBatchBytes < 64 || maxBatchBytes > BIN_STREAM_MAX_PAYLOAD) {
        throw Object.assign(new Error(`maxBatchBytes must be 64..${BIN_STREAM_MAX_PAYLOAD}`), {
            code: "NEARDAP_INVALID_ARG"
        });
    }
    const swdClockHz = Math.max(100000, Math.round(Number(options.swdClockHz ?? 8000000)));
    const maxFlushMs = Math.max(1, Math.min(1000, Math.round(Number(options.maxFlushMs ?? 20))));
    const apIndex = (options.apIndex ?? 0) & 0xff;
    const rawKeepalive = Number(options.keepaliveMs ?? 0);
    const keepaliveMs =
        Number.isFinite(rawKeepalive) && rawKeepalive > 0
            ? Math.max(STREAM_MIN_KEEPALIVE_MS, Math.min(65535, Math.round(rawKeepalive)))
            : 0;
    const cswBase = (options.cswBase ?? 0) >>> 0;

    // Header: <BBBBIIHHBBHI (24 bytes; bytes 18..19 = keepaliveMs) + N * <IBBH (8 bytes)
    const buf = Buffer.alloc(24 + variables.length * 8);
    buf[0] = STREAM_SUBCMD_START;
    buf[1] = STREAM_PROTO_VERSION;
    buf[2] = flags;
    buf[3] = variables.length;
    buf.writeUInt32LE(rate >>> 0, 4);
    buf.writeUInt32LE(swdClockHz >>> 0, 8);
    buf.writeUInt16LE(maxBatchBytes, 12);
    buf.writeUInt16LE(maxFlushMs, 14);
    buf[16] = apIndex;
    buf.writeUInt16LE(keepaliveMs, 18);
    buf.writeUInt32LE(cswBase, 20);

    let off = 24;
    for (const v of variables) {
        if (v.size !== 1 && v.size !== 2 && v.size !== 4) {
            throw Object.assign(new Error(`Unsupported Near-DAP variable size: ${v.size}`), {
                code: "NEARDAP_INVALID_ARG"
            });
        }
        buf.writeUInt32LE(v.addr >>> 0, off);
        buf[off + 4] = v.size;
        buf[off + 5] = v.isDpReg ? STREAM_VAR_FLAG_DP_REG : 0;
        buf.writeUInt16LE(0, off + 6);
        off += 8;
    }
    return buf;
}

/** @param {Buffer} payload */
function parseStreamStartRsp(payload) {
    if (!payload || payload.length < STREAM_START_RSP_SIZE) {
        throw Object.assign(
            new Error(`Short stream start response: ${payload?.length || 0} < ${STREAM_START_RSP_SIZE}`),
            {
                code: "NEARDAP_PROTOCOL"
            }
        );
    }
    return {
        subcmd: payload[0],
        status: payload[1],
        recordBytes: payload[2],
        samplesPerBatch: payload.readUInt16LE(4),
        batchPayloadBytes: payload.readUInt16LE(6),
        sessionId: payload.readUInt16LE(8),
        dpidr: payload.readUInt32LE(12),
        timerClockHz: payload.readUInt32LE(16),
        timerLoadTicks: payload.readUInt32LE(20),
        actualRateHz: payload.readUInt32LE(24) / 1000,
        cswUsed: payload.readUInt32LE(28)
    };
}

/**
 * Encodes an inline STREAM_SUBCMD_MEM_OP (0x04) memory read/write request executed between stream ticks.
 * @param {{ op: number, size: number, addr: number, value?: number, apIndex?: number }} params
 */
function encodeStreamMemOpReq({ op, size, addr, value = 0, apIndex = 0 }) {
    if (op !== STREAM_MEM_OP_READ && op !== STREAM_MEM_OP_WRITE) {
        throw Object.assign(new Error(`Unsupported Near-DAP inline mem op: ${op}`), {
            code: "NEARDAP_INVALID_ARG"
        });
    }
    if (size !== 1 && size !== 2 && size !== 4) {
        throw Object.assign(new Error(`Unsupported Near-DAP inline mem size: ${size}`), {
            code: "NEARDAP_INVALID_ARG"
        });
    }
    const normalizedAddr = addr >>> 0;
    if (normalizedAddr % size !== 0) {
        throw Object.assign(
            new Error(`Unaligned Near-DAP inline mem op: addr=0x${normalizedAddr.toString(16)}, size=${size}`),
            { code: "NEARDAP_INVALID_ARG" }
        );
    }
    const buf = Buffer.alloc(STREAM_MEM_OP_REQ_SIZE);
    buf[0] = STREAM_SUBCMD_MEM_OP;
    buf[1] = op & 0xff;
    buf[2] = size & 0xff;
    buf[3] = apIndex & 0xff;
    buf.writeUInt32LE(normalizedAddr, 4);
    buf.writeUInt32LE(value >>> 0, 8);
    return buf;
}

/** @param {Buffer} payload */
function parseStreamMemOpRsp(payload) {
    if (!payload || payload.length < STREAM_MEM_OP_RSP_SIZE || payload[0] !== STREAM_SUBCMD_MEM_OP) {
        throw Object.assign(
            new Error(`Invalid stream mem-op response: len=${payload?.length || 0}, subcmd=${payload?.[0]}`),
            { code: "NEARDAP_PROTOCOL" }
        );
    }
    return {
        subcmd: payload[0],
        status: payload[1],
        size: payload[2],
        ack: payload[3],
        addr: payload.readUInt32LE(4),
        value: payload.readUInt32LE(8)
    };
}

/**
 * Encodes an inline STREAM_SUBCMD_MEM_OP_BATCH (0x05) memory op sequence executed in one stream gap.
 * @param {Array<{ op: number, size: number, addr: number, value?: number }>} ops
 * @param {{ apIndex?: number, flags?: number }} [options]
 */
function encodeStreamMemBatchReq(ops, options = {}) {
    if (!Array.isArray(ops) || ops.length < 1 || ops.length > STREAM_MEM_BATCH_MAX_OPS) {
        throw Object.assign(new Error(`Invalid Near-DAP inline batch count: ${ops?.length || 0}`), {
            code: "NEARDAP_INVALID_ARG"
        });
    }
    const flags = (options.flags ?? 0) & 0xff;
    if (flags !== 0) {
        throw Object.assign(new Error(`Unsupported Near-DAP inline batch flags: 0x${flags.toString(16)}`), {
            code: "NEARDAP_INVALID_ARG"
        });
    }
    const buf = Buffer.alloc(STREAM_MEM_BATCH_REQ_HDR_SIZE + ops.length * STREAM_MEM_BATCH_ENTRY_SIZE);
    buf[0] = STREAM_SUBCMD_MEM_OP_BATCH;
    buf[1] = ops.length & 0xff;
    buf[2] = (options.apIndex ?? 0) & 0xff;
    buf[3] = flags;
    let off = STREAM_MEM_BATCH_REQ_HDR_SIZE;
    for (const entry of ops) {
        const op = entry?.op;
        const size = entry?.size;
        if (op !== STREAM_MEM_OP_READ && op !== STREAM_MEM_OP_WRITE && op !== STREAM_MEM_OP_EXPECT) {
            throw Object.assign(new Error(`Unsupported Near-DAP inline batch op: ${op}`), {
                code: "NEARDAP_INVALID_ARG"
            });
        }
        if (size !== 1 && size !== 2 && size !== 4) {
            throw Object.assign(new Error(`Unsupported Near-DAP inline batch size: ${size}`), {
                code: "NEARDAP_INVALID_ARG"
            });
        }
        const normalizedAddr = entry.addr >>> 0;
        if (normalizedAddr % size !== 0) {
            throw Object.assign(
                new Error(`Unaligned Near-DAP inline batch op: addr=0x${normalizedAddr.toString(16)}, size=${size}`),
                { code: "NEARDAP_INVALID_ARG" }
            );
        }
        buf[off] = op & 0xff;
        buf[off + 1] = size & 0xff;
        buf.writeUInt32LE(normalizedAddr, off + 2);
        buf.writeUInt32LE((entry.value ?? 0) >>> 0, off + 6);
        off += STREAM_MEM_BATCH_ENTRY_SIZE;
    }
    return buf;
}

/** @param {Buffer} payload */
function parseStreamMemBatchRsp(payload) {
    // Legacy firmware without subcmd 0x05 replies with a 2-byte [0x05, STREAM_STATUS_PARAM_ERR].
    if (
        payload &&
        payload.length === 2 &&
        payload[0] === STREAM_SUBCMD_MEM_OP_BATCH &&
        payload[1] !== STREAM_STATUS_OK
    ) {
        return {
            subcmd: payload[0],
            status: payload[1],
            completedCount: 0,
            lastAck: 0,
            values: []
        };
    }
    if (!payload || payload.length < STREAM_MEM_BATCH_RSP_HDR_SIZE || payload[0] !== STREAM_SUBCMD_MEM_OP_BATCH) {
        throw Object.assign(
            new Error(`Invalid stream mem-batch response: len=${payload?.length || 0}, subcmd=${payload?.[0]}`),
            { code: "NEARDAP_PROTOCOL" }
        );
    }
    const status = payload[1];
    const completedCount = payload[2];
    const lastAck = payload[3];
    if (
        completedCount > STREAM_MEM_BATCH_MAX_OPS ||
        payload.length < STREAM_MEM_BATCH_RSP_HDR_SIZE + completedCount * 4
    ) {
        throw Object.assign(
            new Error(`Truncated stream mem-batch response: len=${payload.length}, completedCount=${completedCount}`),
            { code: "NEARDAP_PROTOCOL" }
        );
    }
    const values = new Array(completedCount);
    for (let i = 0; i < completedCount; i++) {
        values[i] = payload.readUInt32LE(STREAM_MEM_BATCH_RSP_HDR_SIZE + i * 4);
    }
    return {
        subcmd: payload[0],
        status,
        completedCount,
        lastAck,
        values
    };
}

/** @param {Buffer} payload */
function parseStreamTargetStats(payload) {
    if (!payload || payload.length < STREAM_STATS_RSP_SIZE) {
        throw Object.assign(
            new Error(`Short stream stats response: ${payload?.length || 0} < ${STREAM_STATS_RSP_SIZE}`),
            {
                code: "NEARDAP_PROTOCOL"
            }
        );
    }
    const rawErrIdx = payload[6];
    const lastErrAck = payload[7];
    const stats = {
        subcmd: payload[0],
        status: payload[1],
        running: payload[2] !== 0,
        varCount: payload[3],
        sessionId: payload.readUInt16LE(4),
        lastErrVarIdx: lastErrAck !== 0 && rawErrIdx !== 0xff ? rawErrIdx : null,
        lastErrAck,
        samplesCaptured: payload.readUInt32LE(8),
        samplesDroppedOverrun: payload.readUInt32LE(12),
        batchesBuilt: payload.readUInt32LE(16),
        batchesSent: payload.readUInt32LE(20),
        batchesDroppedTx: payload.readUInt32LE(24),
        swdErrors: payload.readUInt32LE(28),
        swdReadUsMin: payload.readUInt32LE(32),
        swdReadUsMax: payload.readUInt32LE(36),
        swdReadUsAvg: payload.readUInt32LE(40),
        sleCreditWaits: payload.readUInt32LE(44),
        startTsUs: payload.readBigUInt64LE(48),
        lastTsUs: payload.readBigUInt64LE(56)
    };
    const tag = payload.length >= STREAM_STATS_RSP_SIZE + 24 ? payload.subarray(64, 68).toString("ascii") : "";
    if (tag === "STG1" || tag === "STG2") {
        stats.batchesDroppedRing = payload.readUInt32LE(68);
        stats.batchesDroppedTxSubmit = payload.readUInt32LE(72);
        stats.batchesDroppedPreempt = payload.readUInt32LE(76);
        stats.sleCreditWaitUs = payload.readUInt32LE(80);
        stats.sleTxSubmitOk = payload.readUInt32LE(84);
        if (tag === "STG2" && payload.length >= STREAM_STATS_RSP_SIZE + 32) {
            stats.faultedVarMask = payload.readBigUInt64LE(88);
        }
    }
    return stats;
}

/** @param {Buffer} payload */
function parseStreamHostStats(payload) {
    if (!payload || payload.length < BIN_HOST_STATS_PAYLOAD_SIZE) {
        throw Object.assign(
            new Error(`Short host stream stats: ${payload?.length || 0} < ${BIN_HOST_STATS_PAYLOAD_SIZE}`),
            {
                code: "NEARDAP_PROTOCOL"
            }
        );
    }
    const sleRxFrames = payload.readUInt32LE(4);
    const sleRxBytes = payload.readUInt32LE(8);
    const sleRxFirstUs = payload.readBigUInt64LE(32);
    const sleRxLastUs = payload.readBigUInt64LE(40);
    const elapsedUs = sleRxLastUs > sleRxFirstUs ? Number(sleRxLastUs - sleRxFirstUs) : 0;
    const sleKibPerSec = elapsedUs > 0 && sleRxFrames > 1 ? sleRxBytes / (elapsedUs / 1e6) / 1024 : 0;
    return {
        sinkOnly: payload[0] !== 0,
        ringUsed: payload[1],
        sessionId: payload.readUInt16LE(2),
        sleRxFrames,
        sleRxBytes,
        sleRxSeqGaps: payload.readUInt32LE(12),
        uartTxFrames: payload.readUInt32LE(16),
        uartTxDrops: payload.readUInt32LE(20),
        sleRxLastFrameLen: payload.readUInt32LE(24),
        sleRxSidRejected: payload.readUInt32LE(28),
        sleRxFirstUs,
        sleRxLastUs,
        sleRxElapsedUs: elapsedUs,
        sleRxKibPerSec: Math.round(sleKibPerSec * 100) / 100
    };
}

/**
 * Decodes a unidirectional 24-byte-header stream batch payload into timestamped raw byte slices.
 * @param {Buffer} payload
 * @param {number[] | null} [varSizes]
 */
function parseStreamBatch(payload, varSizes = null) {
    if (!payload || payload.length < STREAM_BATCH_HDR_SIZE) {
        throw Object.assign(
            new Error(`Short stream batch payload: ${payload?.length || 0} < ${STREAM_BATCH_HDR_SIZE}`),
            {
                code: "NEARDAP_PROTOCOL"
            }
        );
    }
    const version = payload[0];
    const flags = payload[1];
    const sessionId = payload.readUInt16LE(2);
    const frameSeq = payload.readUInt32LE(4);
    const firstSampleIdx = payload.readUInt32LE(8);
    const baseTsUs = payload.readBigUInt64LE(12);
    const sampleCount = payload.readUInt16LE(20);
    const recordBytes = payload[22];
    const varCount = payload[23];
    const hasMask = (flags & STREAM_BATCH_FLAG_FAULT_MASK) !== 0;
    const isolated = (flags & STREAM_BATCH_FLAG_FAULT_ISOLATED) !== 0;
    const expectedLen = STREAM_BATCH_HDR_SIZE + sampleCount * recordBytes + (hasMask ? 10 : 0);
    if (payload.length < expectedLen) {
        throw Object.assign(new Error(`Truncated stream batch: ${payload.length} < ${expectedLen}`), {
            code: "NEARDAP_PROTOCOL"
        });
    }

    const faultedVarMask = hasMask ? payload.readBigUInt64LE(expectedLen - 10) : 0n;
    if ((isolated && !hasMask) || (hasMask && (!faultedVarMask || faultedVarMask >> BigInt(varCount)))) {
        throw Object.assign(new Error("Invalid stream fault mask"), { code: "NEARDAP_PROTOCOL" });
    }
    const deltaTs = (flags & STREAM_BATCH_FLAG_DELTA_TS) !== 0;
    const sizes = varSizes ? varSizes : new Array(varCount).fill(4);
    if (sizes.length !== varCount) {
        throw Object.assign(new Error(`varSizes length ${sizes.length} !== varCount ${varCount}`), {
            code: "NEARDAP_PROTOCOL"
        });
    }
    const tsBytes = deltaTs ? 2 : 4;
    const expectedRecBytes = tsBytes + sizes.reduce((sum, sz) => sum + sz, 0);
    if (expectedRecBytes !== recordBytes) {
        throw Object.assign(new Error(`Record size mismatch: expected=${expectedRecBytes} header=${recordBytes}`), {
            code: "NEARDAP_PROTOCOL"
        });
    }

    const samples = new Array(sampleCount);
    let offset = STREAM_BATCH_HDR_SIZE;
    if (deltaTs) {
        let curTs = baseTsUs;
        for (let idx = 0; idx < sampleCount; idx++) {
            const dt = payload.readUInt16LE(offset);
            offset += 2;
            if (idx > 0) curTs += BigInt(dt);
            const rawValues = new Array(varCount);
            for (let v = 0; v < varCount; v++) {
                const sz = sizes[v];
                rawValues[v] = payload.subarray(offset, offset + sz);
                offset += sz;
            }
            samples[idx] = { tsUs: curTs, rawValues };
        }
    } else {
        const hiBase = baseTsUs & ~0xffffffffn;
        const loBase = Number(baseTsUs & 0xffffffffn);
        for (let idx = 0; idx < sampleCount; idx++) {
            const tsLo = payload.readUInt32LE(offset);
            offset += 4;
            let tsFull = hiBase + BigInt(tsLo);
            if (tsLo < loBase) tsFull += 0x100000000n;
            const rawValues = new Array(varCount);
            for (let v = 0; v < varCount; v++) {
                const sz = sizes[v];
                rawValues[v] = payload.subarray(offset, offset + sz);
                offset += sz;
            }
            samples[idx] = { tsUs: tsFull, rawValues };
        }
    }

    return {
        version,
        flags,
        deltaTs,
        isFinal: (flags & STREAM_BATCH_FLAG_FINAL) !== 0,
        hadOverrun: (flags & STREAM_BATCH_FLAG_OVERRUN) !== 0,
        hadSwdError: (flags & STREAM_BATCH_FLAG_SWD_ERR) !== 0,
        hadRingDrop: (flags & STREAM_BATCH_FLAG_RING_DROP) !== 0,
        faultIsolated: isolated,
        faultedVarMask,
        lastErrVarIdx: hasMask ? payload[expectedLen - 2] : null,
        lastErrAck: hasMask ? payload[expectedLen - 1] : 0,
        sessionId,
        frameSeq,
        firstSampleIdx,
        baseTsUs,
        sampleCount,
        recordBytes,
        varCount,
        rawLen: expectedLen,
        samples
    };
}

/**
 * Normalizes and validates an explicit Near-DAP SLE peer specification.
 * Accepts "", "ANY", or a 12-hex unicast MAC (with optional ":" or "-" separators).
 * @param {unknown} value
 * @returns {string}
 */
function normalizeNearDapPeer(value) {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") {
        throw Object.assign(new Error("Near-DAP peer must be a string"), {
            code: "NEARDAP_PEER_INVALID",
            i18nKey: "err.NEARDAP_PEER_INVALID"
        });
    }
    const trimmed = value.trim();
    if (!trimmed) return "";
    if (trimmed.toUpperCase() === "ANY") return "ANY";
    const compact = trimmed.replace(/[:-]/g, "").toUpperCase();
    if (!/^[0-9A-F]{12}$/.test(compact)) {
        throw Object.assign(new Error(`Invalid Near-DAP peer MAC: ${trimmed}`), {
            code: "NEARDAP_PEER_INVALID",
            i18nKey: "err.NEARDAP_PEER_INVALID"
        });
    }
    if (compact === "000000000000") {
        throw Object.assign(new Error("Near-DAP peer MAC cannot be all zeros; use ANY to clear pairing"), {
            code: "NEARDAP_PEER_INVALID",
            i18nKey: "err.NEARDAP_PEER_INVALID"
        });
    }
    const firstByte = Number.parseInt(compact.slice(0, 2), 16);
    if ((firstByte & 0x01) !== 0) {
        throw Object.assign(new Error(`Invalid multicast Near-DAP peer MAC: ${compact}`), {
            code: "NEARDAP_PEER_INVALID",
            i18nKey: "err.NEARDAP_PEER_INVALID"
        });
    }
    return compact;
}

/**
 * Parses and validates a Near-DAP Wi-Fi TCP endpoint (`host`, `host:port`, `tcp://host:port`, or `[ipv6]:port`).
 * Returns null for an empty string.
 * @param {unknown} value
 * @returns {{ host: string, port: number, address: string, canonical: string } | null}
 */
function parseNearDapWifiHost(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
        throw Object.assign(new Error("Near-DAP Wi-Fi host must be a string"), {
            code: "NEARDAP_WIFI_HOST_INVALID",
            i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
        });
    }
    const trimmed = value.trim();
    if (!trimmed) return null;
    const stripped = trimmed.replace(/^tcp:\/\//i, "");
    if (!stripped || /[\s/?#@\\]/.test(stripped)) {
        throw Object.assign(new Error(`Invalid Near-DAP Wi-Fi host: ${trimmed}`), {
            code: "NEARDAP_WIFI_HOST_INVALID",
            i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
        });
    }

    let host = "";
    let portText = "";
    if (stripped.startsWith("[")) {
        const closeIdx = stripped.indexOf("]");
        if (closeIdx < 2) {
            throw Object.assign(new Error(`Invalid IPv6 Near-DAP Wi-Fi host: ${trimmed}`), {
                code: "NEARDAP_WIFI_HOST_INVALID",
                i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
            });
        }
        host = stripped.slice(1, closeIdx);
        const rest = stripped.slice(closeIdx + 1);
        if (rest) {
            if (!rest.startsWith(":")) {
                throw Object.assign(new Error(`Invalid Near-DAP Wi-Fi host: ${trimmed}`), {
                    code: "NEARDAP_WIFI_HOST_INVALID",
                    i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
                });
            }
            portText = rest.slice(1);
        }
        if (!net.isIPv6(host)) {
            throw Object.assign(new Error(`Invalid IPv6 Near-DAP Wi-Fi host: ${trimmed}`), {
                code: "NEARDAP_WIFI_HOST_INVALID",
                i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
            });
        }
    } else if (net.isIPv6(stripped)) {
        host = stripped;
    } else {
        const colonIdx = stripped.lastIndexOf(":");
        if (colonIdx > 0 && stripped.indexOf(":") === colonIdx) {
            host = stripped.slice(0, colonIdx);
            portText = stripped.slice(colonIdx + 1);
        } else {
            host = stripped;
        }
        const isIpv4 = net.isIPv4(host);
        if (!isIpv4 && !HOSTNAME_RE.test(host)) {
            throw Object.assign(new Error(`Invalid Near-DAP Wi-Fi host: ${trimmed}`), {
                code: "NEARDAP_WIFI_HOST_INVALID",
                i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
            });
        }
        if (isIpv4 && host === "0.0.0.0") {
            throw Object.assign(new Error("Near-DAP Wi-Fi host cannot be 0.0.0.0"), {
                code: "NEARDAP_WIFI_HOST_INVALID",
                i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
            });
        }
    }

    let port = DEFAULT_WIFI_PORT;
    if (portText) {
        if (!/^\d{1,5}$/.test(portText)) {
            throw Object.assign(new Error(`Invalid Near-DAP Wi-Fi port: ${portText}`), {
                code: "NEARDAP_WIFI_HOST_INVALID",
                i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
            });
        }
        port = Number.parseInt(portText, 10);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw Object.assign(new Error(`Near-DAP Wi-Fi port out of range: ${portText}`), {
                code: "NEARDAP_WIFI_HOST_INVALID",
                i18nKey: "err.NEARDAP_WIFI_HOST_INVALID"
            });
        }
    }

    const canonical = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
    const address = port === DEFAULT_WIFI_PORT ? host : canonical;
    return { host, port, address, canonical };
}

/** @param {string} line */
function parseAtModeLine(line) {
    const match = AT_MODE_RE.exec(String(line || "").trim());
    return match ? match[1] : null;
}

/**
 * Parses `+E5STAT:<MODE>,<MAC12>,<FW>,<SHA>,<SLE_STATE>,<PEER|NONE>,<PIN|ANY>,<SLERSSI>,`
 * `<WIFI_STATE>,<WIFI_IP>,<WIFI_SAVED>,<WIFIRSSI>,<SWD_OWNER>,<FEATURES_HEX>,<SSID_HEX>`.
 * @param {string} line
 */
function parseAtStatLine(line) {
    const text = String(line || "").trim();
    const idx = text.indexOf("+E5STAT:");
    if (idx < 0) return null;
    const parts = text
        .slice(idx + "+E5STAT:".length)
        .split(",")
        .map((part) => part.trim());
    if (parts.length !== 15) return null;
    const [
        rawMode,
        rawMac,
        fwVersion,
        rawSha,
        rawSleState,
        rawPeer,
        rawPinned,
        rawSleRssi,
        rawWifiState,
        rawWifiIp,
        rawWifiSaved,
        rawWifiRssi,
        rawSwdOwner,
        rawFeatures,
        rawSsidHex
    ] = parts;
    const boardMode = rawMode.toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(BOARD_MODE_VALUES, boardMode)) return null;
    if (!/^[0-9A-Fa-f]{12}$/.test(rawMac)) return null;
    const sleRssiNum = Number.parseInt(rawSleRssi, 10);
    const wifiRssiNum = Number.parseInt(rawWifiRssi, 10);
    const features = Number.parseInt(rawFeatures, 16);
    if (!Number.isFinite(sleRssiNum) || !Number.isFinite(wifiRssiNum) || !Number.isFinite(features)) return null;
    const peerMac = /^[0-9A-Fa-f]{12}$/.test(rawPeer) ? rawPeer.toUpperCase() : "";
    const pinnedMac = /^[0-9A-Fa-f]{12}$/.test(rawPinned) ? rawPinned.toUpperCase() : "";
    const wifiState = rawWifiState.toUpperCase();
    const wifiIp = net.isIPv4(rawWifiIp) && rawWifiIp !== "0.0.0.0" ? rawWifiIp : "";
    const wifiEndpoint = wifiState === "READY" && wifiIp ? `${wifiIp}:${DEFAULT_WIFI_PORT}` : "";
    let wifiSsid = "";
    if (
        rawSsidHex &&
        rawSsidHex.toUpperCase() !== "NONE" &&
        /^[0-9A-Fa-f]+$/.test(rawSsidHex) &&
        rawSsidHex.length % 2 === 0
    ) {
        wifiSsid = Buffer.from(rawSsidHex, "hex").toString("utf8");
    }
    return {
        boardMode,
        localMac: rawMac.toUpperCase(),
        fwVersion: fwVersion || "",
        gitSha: rawSha && rawSha !== "unknown" ? rawSha : "",
        linkState: rawSleState.toUpperCase(),
        peerMac,
        peerKnown: true,
        peerPinned: Boolean(pinnedMac),
        pinnedMac,
        sleRssi: sleRssiNum < 0 ? sleRssiNum : null,
        wifiState,
        wifiIp,
        wifiEndpoint,
        wifiSaved: rawWifiSaved === "1",
        wifiRssi: wifiRssiNum < 0 ? wifiRssiNum : null,
        swdOwner: rawSwdOwner.toUpperCase() || "NONE",
        features: features >>> 0,
        wifiSsid
    };
}

/** @param {string} line */
function parseAtPeerLine(line) {
    const match = AT_PEER_RE.exec(String(line || "").trim());
    if (!match) return null;
    const pinned = match[1] !== "ANY";
    return {
        pinned,
        peerMac: pinned ? match[1] : ""
    };
}

/** @param {string} line */
function parseAtScanLine(line) {
    const text = String(line || "").trim();
    if (text === "+E5SCAN:NONE") return { none: true };
    const match = AT_SCAN_ENTRY_RE.exec(text);
    if (!match) return null;
    return {
        none: false,
        mac: match[1],
        rssi: Number.parseInt(match[2], 10),
        pinnedTo: match[3] === "ANY" ? "" : match[3],
        ageMs: Number.parseInt(match[4], 10)
    };
}

/** @param {string} line */
function parseAtWifiLine(line) {
    const match = AT_WIFI_RE.exec(String(line || "").trim());
    if (!match) return null;
    return {
        state: match[1],
        ipv4: match[2],
        port: Number.parseInt(match[3], 10)
    };
}

/** @param {string} line */
function parseAtWifiInfoLine(line) {
    const match = AT_WIFI_INFO_RE.exec(String(line || "").trim());
    if (!match) return null;
    const rawRssi = Number.parseInt(match[2], 10);
    return {
        reason: match[1],
        rssi: Number.isFinite(rawRssi) && rawRssi < 0 ? rawRssi : null,
        channel: Number.parseInt(match[3], 10),
        peerIpv4: match[4],
        clientConnected: match[5] === "1",
        deniedCount: Number.parseInt(match[6], 10),
        saved: match[7] === "1"
    };
}

/** @param {string} line */
function parseAtVerLine(line) {
    const match = AT_VER_RE.exec(String(line || "").trim());
    if (!match) return null;
    const rawSleRssi = Number.parseInt(match[6], 10);
    const rawWifiRssi = match[9] !== undefined ? Number.parseInt(match[9], 10) : 0;
    return {
        fwVersion: match[1].trim(),
        protoVer: Number.parseInt(match[2], 10),
        packetSize: Number.parseInt(match[3], 10),
        maxStreamVars: Number.parseInt(match[4], 10),
        swdOwner: match[5],
        sleRssi: Number.isFinite(rawSleRssi) && rawSleRssi < 0 ? rawSleRssi : null,
        features: Number.parseInt(match[7], 16) >>> 0,
        wifiState: match[8] || "",
        wifiRssi: Number.isFinite(rawWifiRssi) && rawWifiRssi < 0 ? rawWifiRssi : null,
        gitSha: (match[10] || "").trim()
    };
}

/**
 * Parses a UDP port-4441 Near-DAP LAN discovery response:
 * `NEARDAP!1,<MAC>,<IPV4>,<PORT>,<RSSI>,<CHANNEL>,<BUSY>`
 * @param {string | Buffer} message
 * @param {string} remoteAddress
 */
function parseWifiDiscoveryReply(message, remoteAddress) {
    const fallbackHost = String(remoteAddress || "").trim();
    const text = Buffer.isBuffer(message) ? message.toString("ascii") : String(message || "");
    const firstLine = text.split(/\r?\n/, 1)[0].trim();
    if (!firstLine.startsWith("NEARDAP!1,")) return null;
    const parts = firstLine.split(",");
    if (parts.length < 7) return null;
    const mac = String(parts[1] || "")
        .trim()
        .toUpperCase();
    const advertisedHost = String(parts[2] || "").trim();
    const host = net.isIPv4(advertisedHost) && advertisedHost !== "0.0.0.0" ? advertisedHost : fallbackHost;
    const port = Number.parseInt(String(parts[3] || ""), 10);
    const rawRssi = Number.parseInt(String(parts[4] || ""), 10);
    const channel = Number.parseInt(String(parts[5] || ""), 10);
    const busy = String(parts[6] || "").trim() === "1";
    if (
        !host ||
        (!net.isIPv4(host) && !net.isIPv6(host)) ||
        host === "0.0.0.0" ||
        !/^[0-9A-F]{12}$/.test(mac) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535
    ) {
        return null;
    }
    const endpoint = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
    const address = port === DEFAULT_WIFI_PORT ? host : endpoint;
    return {
        mac,
        host,
        port,
        rssi: Number.isFinite(rawRssi) && rawRssi < 0 ? rawRssi : null,
        channel: Number.isInteger(channel) && channel >= 0 ? channel : 0,
        busy,
        state: "READY",
        endpoint,
        address
    };
}

/**
 * Builds a compact RFC 6762 mDNS PTR query for `_neardap._tcp.local`.
 * @param {string} [serviceName]
 */
function encodeMdnsPtrQuery(serviceName = MDNS_SERVICE_TYPE) {
    const labels = String(serviceName || MDNS_SERVICE_TYPE)
        .split(".")
        .filter(Boolean);
    const parts = [Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])];
    for (const label of labels) {
        const b = Buffer.from(label, "ascii");
        if (b.length > 63) throw new Error("mDNS label exceeds 63 bytes");
        parts.push(Buffer.from([b.length]), b);
    }
    parts.push(Buffer.from([0, 0, 12, 0, 1])); // root NUL, QTYPE=PTR(12), QCLASS=IN(1)
    return Buffer.concat(parts);
}

function readDnsName(buf, startOffset) {
    const labels = [];
    let off = startOffset;
    let endOffset = -1;
    let jumps = 0;
    while (off < buf.length) {
        const len = buf[off];
        if (len === 0) {
            if (endOffset < 0) endOffset = off + 1;
            return { name: labels.join("."), nextOffset: endOffset };
        }
        if ((len & 0xc0) === 0xc0) {
            if (off + 1 >= buf.length || ++jumps > 16) return null;
            const ptr = ((len & 0x3f) << 8) | buf[off + 1];
            if (ptr >= buf.length) return null;
            if (endOffset < 0) endOffset = off + 2;
            off = ptr;
            continue;
        }
        if ((len & 0xc0) !== 0 || off + 1 + len > buf.length) return null;
        labels.push(buf.subarray(off + 1, off + 1 + len).toString("ascii"));
        off += 1 + len;
    }
    return null;
}

/**
 * Parses an mDNS response containing Near-DAP PTR/SRV/TXT/A records (`_neardap._tcp.local`).
 * @param {Buffer} message
 * @param {string} [remoteAddress]
 */
function parseMdnsNearDapReply(message, remoteAddress = "") {
    if (!Buffer.isBuffer(message) || message.length < 12) return null;
    const flags = message.readUInt16BE(2);
    if ((flags & 0x8000) === 0) return null;
    const qdCount = message.readUInt16BE(4);
    const rrCount = message.readUInt16BE(6) + message.readUInt16BE(8) + message.readUInt16BE(10);
    if (rrCount === 0 || rrCount > 64) return null;

    let off = 12;
    for (let i = 0; i < qdCount; i++) {
        const q = readDnsName(message, off);
        if (!q || q.nextOffset + 4 > message.length) return null;
        off = q.nextOffset + 4;
    }

    let matchedService = false;
    let port = DEFAULT_WIFI_PORT;
    let host = "";
    let mac = "";
    let busy = false;
    let fwVersion = "";

    for (let i = 0; i < rrCount; i++) {
        const owner = readDnsName(message, off);
        if (!owner || owner.nextOffset + 10 > message.length) break;
        const rrType = message.readUInt16BE(owner.nextOffset);
        const rdLen = message.readUInt16BE(owner.nextOffset + 8);
        const rdataStart = owner.nextOffset + 10;
        const rdataEnd = rdataStart + rdLen;
        if (rdataEnd > message.length) break;
        const ownerLower = owner.name.toLowerCase();

        if (rrType === 12 && ownerLower === MDNS_SERVICE_TYPE) {
            const target = readDnsName(message, rdataStart);
            if (target?.name.toLowerCase().endsWith("." + MDNS_SERVICE_TYPE)) matchedService = true;
        } else if (rrType === 33 && ownerLower.endsWith("." + MDNS_SERVICE_TYPE) && rdLen >= 6) {
            matchedService = true;
            const srvPort = message.readUInt16BE(rdataStart + 4);
            if (srvPort >= 1 && srvPort <= 65535) port = srvPort;
        } else if (rrType === 16 && ownerLower.endsWith("." + MDNS_SERVICE_TYPE)) {
            matchedService = true;
            let p = rdataStart;
            while (p < rdataEnd) {
                const segLen = message[p++];
                if (p + segLen > rdataEnd) break;
                const entry = message.subarray(p, p + segLen).toString("ascii");
                p += segLen;
                const eq = entry.indexOf("=");
                if (eq <= 0) continue;
                const k = entry.slice(0, eq).toLowerCase();
                const v = entry.slice(eq + 1).trim();
                if (k === "mac" && /^[0-9A-Fa-f]{12}$/.test(v)) mac = v.toUpperCase();
                else if (k === "busy") busy = v === "1";
                else if (k === "fw") fwVersion = v;
            }
        } else if (rrType === 1 && rdLen === 4) {
            const ip = `${message[rdataStart]}.${message[rdataStart + 1]}.${message[rdataStart + 2]}.${message[rdataStart + 3]}`;
            if (ip !== "0.0.0.0") host = ip;
        }
        off = rdataEnd;
    }

    const fallbackHost = String(remoteAddress || "").trim();
    const resolvedHost = host || (net.isIPv4(fallbackHost) && fallbackHost !== "0.0.0.0" ? fallbackHost : "");
    if (!matchedService || !mac || !resolvedHost) return null;
    const endpoint = `${resolvedHost}:${port}`;
    const address = port === DEFAULT_WIFI_PORT ? resolvedHost : endpoint;
    return {
        mac,
        host: resolvedHost,
        port,
        rssi: null,
        channel: 0,
        busy,
        fwVersion,
        state: "READY",
        endpoint,
        address,
        source: "mdns"
    };
}

/**
 * Classifies a negative dBm RSSI reading into a 5-tier quality level.
 * @param {number | null | undefined} rssi
 * @returns {"excellent" | "good" | "fair" | "weak" | "unavailable"}
 */
function classifyRssiLevel(rssi) {
    if (typeof rssi !== "number" || !Number.isFinite(rssi) || rssi >= 0) return "unavailable";
    if (rssi >= -55) return "excellent";
    if (rssi >= -70) return "good";
    if (rssi >= -82) return "fair";
    return "weak";
}

class TcpDapFrameParser extends GenericTcpDapFrameParser {
    constructor(options = {}) {
        super({ maxPayload: BIN_STREAM_MAX_PAYLOAD, errorCode: "NEARDAP_PROTOCOL", ...options });
    }
}

module.exports = {
    BIN_PROTO_VERSION,
    BIN_MAGIC_0,
    BIN_MAGIC_1,
    BIN_MAGIC,
    BIN_HEADER_SIZE,
    BIN_CRC_SIZE,
    BIN_STATUS_PAYLOAD_SIZE,
    BIN_CMD_PING,
    BIN_CMD_DAP_WIRED,
    BIN_CMD_DAP_SLE,
    BIN_CMD_SET_MODE,
    BIN_CMD_EXIT_BIN,
    BIN_CMD_SET_PEER,
    BIN_CMD_SET_INTV,
    BIN_CMD_STREAM_CTRL_SLE,
    BIN_CMD_STREAM_CTRL_WIRED,
    BIN_CMD_STREAM_DATA,
    BIN_CMD_STREAM_HOST_CTRL,
    BIN_CMD_NEW_SESSION,
    BIN_CMD_TRANSFER_ABORT,
    BIN_CMD_SCAN,
    BIN_CMD_IDENTIFY,
    BIN_CMD_REBOOT,
    BIN_SESSION_FLAG_WIRED,
    BIN_SESSION_FLAG_SLE_RX_DMA,
    BIN_SESSION_PROFILE_DEFAULT,
    BIN_SESSION_PROFILE_FLASH,
    BIN_SESSION_PROFILE_DEBUG_RTT,
    BIN_SESSION_PROFILE_STREAM,
    BIN_SCAN_ENTRY_SIZE,
    FW_FEAT_NRESET,
    FW_FEAT_TIMESTAMP,
    FW_FEAT_ATOMIC_CMD,
    FW_FEAT_STREAM_MEM_OP,
    FW_FEAT_WIFI_SAVE_DISC,
    FW_FEAT_BIN_SELF_RECOVERY,
    FW_FEAT_WIRED_SESSION_PAUSE,
    FW_FEAT_HIGH_RATE_STOP_SAFE,
    FW_FEAT_STREAM_MEM_BATCH,
    FW_FEAT_SLE_RX_DMA,
    FW_FEAT_SLE_RX_DMA_ACTIVE,
    FW_FEAT_SESSION_PROFILE,
    FW_FEAT_STREAM_AUTO_RATE,
    FW_FEAT_WIFI_STATUS_FRAME,
    FW_FEAT_MODE_SELECT,
    FW_FEAT_SYMMETRIC_SLE,
    BIN_MODE_IDLE,
    BIN_MODE_WIRED,
    BIN_MODE_SLE,
    BIN_MODE_WIFI,
    BIN_MODE_UNPAIR,
    BIN_STATUS_OK,
    BIN_STATUS_SLE_LINK,
    BIN_STATUS_PARAM_ERR,
    BIN_STATUS_CRC_ERR,
    BIN_STATUS_UNKNOWN_CMD,
    BIN_STATUS_BUSY,
    DAP_HID_PACKET_SIZE,
    DAP_PACKET_SIZE,
    DAP_DEFAULT_PACKET_COUNT,
    DEFAULT_AT_BAUD,
    DEFAULT_HIGH_BAUD,
    DEFAULT_SLE_INTERVAL,
    DEFAULT_WIFI_PORT,
    WIFI_DISCOVERY_PORT,
    WIFI_DISCOVERY_REQUEST,
    MDNS_MULTICAST_ADDR,
    MDNS_PORT,
    MDNS_SERVICE_TYPE,
    BIN_STREAM_MAX_PAYLOAD,
    BIN_STREAM_DEFAULT_BATCH_BYTES,
    BIN_HOST_CTRL_GET_STATS,
    BIN_HOST_CTRL_SET_SINK_ONLY,
    BIN_HOST_CTRL_RESET_STATS,
    BIN_HOST_CTRL_SET_RATE_POLICY,
    BIN_HOST_CTRL_SET_FLASH_FREEZE,
    BIN_HOST_STATS_PAYLOAD_SIZE,
    STREAM_PROTO_VERSION,
    STREAM_SUBCMD_START,
    STREAM_SUBCMD_STOP,
    STREAM_SUBCMD_STATS,
    STREAM_SUBCMD_MEM_OP,
    STREAM_SUBCMD_MEM_OP_BATCH,
    STREAM_MEM_OP_READ,
    STREAM_MEM_OP_WRITE,
    STREAM_MEM_OP_EXPECT,
    STREAM_MEM_OP_REQ_SIZE,
    STREAM_MEM_OP_RSP_SIZE,
    STREAM_MEM_BATCH_MAX_OPS,
    STREAM_MEM_BATCH_REQ_HDR_SIZE,
    STREAM_MEM_BATCH_ENTRY_SIZE,
    STREAM_MEM_BATCH_RSP_HDR_SIZE,
    STREAM_FLAG_DELTA_TS,
    STREAM_FLAG_AUTO_ATTACH,
    STREAM_FLAG_KEEP_CONNECTED,
    STREAM_FLAG_SYNTHETIC,
    STREAM_FLAG_SKIP_SWD_ERR,
    STREAM_FLAG_AUTO_MAX_RATE,
    STREAM_FLAG_ISOLATE_FAULT,
    STREAM_VAR_FLAG_DP_REG,
    STREAM_BATCH_FLAG_DELTA_TS,
    STREAM_BATCH_FLAG_FINAL,
    STREAM_BATCH_FLAG_OVERRUN,
    STREAM_BATCH_FLAG_SWD_ERR,
    STREAM_BATCH_FLAG_RING_DROP,
    STREAM_BATCH_FLAG_FAULT_ISOLATED,
    STREAM_BATCH_FLAG_FAULT_MASK,
    STREAM_STATUS_OK,
    STREAM_STATUS_PARAM_ERR,
    STREAM_STATUS_SWD_FAIL,
    STREAM_STATUS_BUSY,
    STREAM_STATUS_TIMER_FAIL,
    STREAM_STATUS_STOP_TIMEOUT,
    STREAM_STATUS_UNAVAILABLE,
    STREAM_STATUS_VALUE_MISMATCH,
    STREAM_MAX_VARS,
    STREAM_MAX_RATE_HZ,
    STREAM_MIN_KEEPALIVE_MS,
    STREAM_START_RSP_SIZE,
    STREAM_STATS_RSP_SIZE,
    STREAM_BATCH_HDR_SIZE,
    TCP_SIGNATURE,
    TCP_REQ_TYPE,
    TCP_RSP_TYPE,
    TCP_STREAM_CTRL_REQ_TYPE,
    TCP_STREAM_CTRL_RSP_TYPE,
    TCP_STREAM_DATA_TYPE,
    TCP_STATUS_REQ_TYPE,
    TCP_STATUS_RSP_TYPE,
    BOARD_MODES,
    BOARD_MODE_VALUES,
    SLE_LINK_SIDES,
    BIN_LINK_STATES,
    BIN_PHY_NAMES,
    SWD_OWNER_NAMES,
    WIFI_STATE_NAMES,
    crc16Ccitt,
    encodeBinFrame,
    BinFrameParser,
    parseBinStatus,
    parseBinScanResponse,
    normalizeNearDapPeer,
    parseNearDapWifiHost,
    parseAtModeLine,
    parseAtStatLine,
    parseAtPeerLine,
    parseAtScanLine,
    parseAtWifiLine,
    parseAtWifiInfoLine,
    parseAtVerLine,
    parseWifiDiscoveryReply,
    encodeMdnsPtrQuery,
    parseMdnsNearDapReply,
    classifyRssiLevel,
    dapCommandLength,
    encodeStreamStartReq,
    encodeStreamMemOpReq,
    parseStreamMemOpRsp,
    encodeStreamMemBatchReq,
    parseStreamMemBatchRsp,
    parseStreamStartRsp,
    parseStreamTargetStats,
    parseStreamHostStats,
    parseStreamBatch,
    encodeTcpDapPacket,
    TcpDapFrameParser
};
