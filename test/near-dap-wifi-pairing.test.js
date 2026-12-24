"use strict";

const assert = require("assert");
const fs = require("fs");
const net = require("net");
const path = require("path");
const { JSDOM } = require("jsdom");
const { scenario } = require("./helpers/scenario");
const { waitFor } = require("./helpers/wait");
const { createFixture } = require("./helpers/service-fixture");
const { loadProvider } = require("./helpers/load-provider");
const {
    BIN_CMD_EXIT_BIN,
    BIN_CMD_IDENTIFY,
    BIN_CMD_PING,
    BIN_CMD_NEW_SESSION,
    BIN_CMD_REBOOT,
    BIN_CMD_SET_MODE,
    BIN_CMD_SET_PEER,
    BIN_LINK_STATES,
    BIN_MODE_SLE,
    BIN_MODE_UNPAIR,
    BIN_PROTO_VERSION,
    BIN_STATUS_BUSY,
    BIN_STATUS_OK,
    BIN_STATUS_PARAM_ERR,
    BIN_STATUS_PAYLOAD_SIZE,
    BOARD_MODE_VALUES,
    DEFAULT_WIFI_PORT,
    STREAM_BATCH_HDR_SIZE,
    STREAM_MEM_OP_RSP_SIZE,
    STREAM_MEM_OP_WRITE,
    STREAM_PROTO_VERSION,
    STREAM_START_RSP_SIZE,
    STREAM_STATS_RSP_SIZE,
    STREAM_STATUS_OK,
    STREAM_STATUS_SWD_FAIL,
    STREAM_SUBCMD_MEM_OP,
    STREAM_SUBCMD_START,
    STREAM_SUBCMD_STATS,
    STREAM_SUBCMD_STOP,
    TCP_REQ_TYPE,
    TCP_RSP_TYPE,
    TCP_STATUS_REQ_TYPE,
    TCP_STATUS_RSP_TYPE,
    TCP_STREAM_CTRL_REQ_TYPE,
    TCP_STREAM_CTRL_RSP_TYPE,
    TCP_STREAM_DATA_TYPE,
    BinFrameParser,
    TcpDapFrameParser,
    encodeBinFrame,
    encodeTcpDapPacket,
    normalizeNearDapPeer,
    parseAtPeerLine,
    parseAtScanLine,
    parseAtStatLine,
    parseAtWifiLine,
    parseBinStatus,
    parseNearDapWifiHost
} = require("../src/nearDapProtocol");
const { NearDapTransport } = require("../src/nearDapTransport");
const { NearDapWifiTransport } = require("../src/nearDapWifiTransport");
const { NearDapSamplingSession } = require("../src/nearDapSession");
const {
    configureNearDapPeer,
    selectNearDapMode,
    configureNearDapWifi,
    identifyNearDapBoard,
    readNearDapBoardInfo,
    rebootNearDapBoard,
    scanNearDapTargets,
    unpairNearDapBoard,
    validateWifiProvisionParams
} = require("../src/nearDapControl");
const { createNearDapBackend } = require("../src/backends/nearDap");
const { BackendRegistry, BackendRouter } = require("../src/backends");
const { SamplingConfiguration } = require("../src/services/samplingConfiguration");
const { NearDapActions } = require("../src/backends/nearDap/actions");
const { ProbeInventoryService } = require("../src/services/probeInventoryService");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { formatNearDapDevice } = require("../src/nearDapDiscovery");

function createFastClock() {
    let time = 1000;
    return {
        now: () => time,
        monotonicMs: () => time,
        schedule(fn, ms) {
            const delta = Math.max(0, Number(ms) || 0);
            return setImmediate(() => {
                time += delta;
                fn();
            });
        },
        cancel(id) {
            clearImmediate(id);
        }
    };
}

function buildStatusBuf({
    protoVer = BIN_PROTO_VERSION,
    flags = 0xc7,
    packetSize = 1024,
    boardMode = BIN_MODE_SLE,
    sleLinkSide = 1,
    wifiSaved = false,
    linkState = 5,
    localMac = "E2BB006329A6",
    peerMac = "E2826BF1714E",
    pinnedMac = "",
    features = 0xffff,
    wifiState = 0,
    wifiRssi = 0,
    recommendedPipeline = 1
} = {}) {
    const buf = Buffer.alloc(BIN_STATUS_PAYLOAD_SIZE);
    buf[0] = protoVer;
    buf[1] = flags;
    buf.writeUInt16LE(packetSize, 2);
    buf.writeUInt32LE(2000000, 4);
    buf[8] = boardMode;
    buf[9] = (sleLinkSide & 0x03) | (wifiSaved ? 0x04 : 0);
    buf[10] = linkState;
    buf[11] = 2;
    buf[12] = 10;
    buf.writeUInt16LE(32, 13);
    buf.writeUInt16LE(1360, 15);
    if (localMac) Buffer.from(localMac, "hex").copy(buf, 17);
    if (peerMac) Buffer.from(peerMac, "hex").copy(buf, 23);
    if (pinnedMac) Buffer.from(pinnedMac, "hex").copy(buf, 29);
    buf[35] = 0;
    buf[36] = 4;
    buf[37] = 0;
    buf[38] = 48;
    buf[39] = 2;
    buf.writeUInt16LE(features, 41);
    buf[43] = wifiState;
    buf.writeInt8(wifiRssi, 44);
    Buffer.from("1b1e152\0", "ascii").copy(buf, 45);
    buf[53] = recommendedPipeline;
    return buf;
}

class FakeSerialBoard {
    constructor(opts = {}) {
        this.localMac = opts.localMac || "E2BB006329A6";
        this.peerMac = opts.peerMac || "E2826BF1714E";
        this.pinnedMac = opts.pinnedMac || "";
        this.mode = opts.mode || "SLE";
        this.linkState = opts.linkState ?? 5;
        this.binaryMode = opts.binaryMode === true;
        this.supportActiveScan = opts.supportActiveScan !== false;
        this.supportV2At = opts.supportV2At === true;
        this.wifiInfoLine = opts.wifiInfoLine || "";
        this.scanEntries = opts.scanEntries || [];
        this.wifiStates = opts.wifiStates || [
            { state: "JOINING", ipv4: "0.0.0.0", port: 4441 },
            { state: "DHCP", ipv4: "0.0.0.0", port: 4441 },
            { state: "READY", ipv4: "192.168.1.50", port: 4441 }
        ];
        this.wifiPollIndex = 0;
        this.wifiStatus = { state: "OFF", ipv4: "0.0.0.0", port: 4441 };
        this.wifiSaved = opts.wifiSaved === true;
        this.forcePeerMacOnReady = opts.forcePeerMacOnReady || null;
        this.seenBinCmds = [];
        this.seenAtCmds = [];
        this.lastSetPeer = null;
        this.lastWifiCommand = "";
        this.parser = new BinFrameParser();
        this.rxChunks = [];
        this.rxWaiters = [];
        this.atBuf = "";
        this.closed = false;
    }

    enqueueRx(buf) {
        if (this.rxWaiters.length) {
            this.rxWaiters.shift()(buf);
        } else {
            this.rxChunks.push(buf);
        }
    }

    statusPayload() {
        const flags = 0xc7 | (this.pinnedMac ? 0x08 : 0x00);
        return buildStatusBuf({
            flags,
            boardMode: BOARD_MODE_VALUES[this.mode] ?? BIN_MODE_SLE,
            wifiSaved: this.wifiSaved,
            linkState: this.linkState,
            localMac: this.localMac,
            peerMac: this.forcePeerMacOnReady || this.peerMac,
            pinnedMac: this.pinnedMac
        });
    }

    createPort(opts = {}) {
        const self = this;
        const clock = opts?.clock || null;
        let lineBuf = "";
        this.closed = false;
        this.rxChunks = [];
        this.rxWaiters = [];
        this.atBuf = "";
        return {
            baudrate: 2000000,
            async setBaudrate(b) {
                this.baudrate = b;
            },
            flushInput() {
                self.rxChunks = [];
                lineBuf = "";
            },
            cancelIo() {
                while (self.rxWaiters.length) self.rxWaiters.shift()(Buffer.alloc(0));
            },
            async write(data) {
                if (!self.binaryMode) {
                    self.atBuf += data.toString("ascii");
                    let nl;
                    while ((nl = self.atBuf.indexOf("\n")) >= 0) {
                        const cmd = self.atBuf.slice(0, nl).trim();
                        self.atBuf = self.atBuf.slice(nl + 1);
                        if (!cmd) continue;
                        self.seenAtCmds.push(cmd);
                        if (cmd === "AT+E5STAT?") {
                            const modeStr = self.modeOverride || self.mode;
                            const stateName = modeStr === "SLE" ? BIN_LINK_STATES[self.linkState] || "SCAN" : "OFF";
                            const peerStr = modeStr === "SLE" && self.peerMac ? self.peerMac : "NONE";
                            const pinStr = self.peerOverride || self.pinnedMac || "ANY";
                            const wifiState = self.wifiStatus.state || "OFF";
                            const wifiIp = self.wifiStatus.ipv4 || "0.0.0.0";
                            self.enqueueRx(
                                Buffer.from(
                                    `+E5STAT:${modeStr},${self.localMac},0.4.0,1b1e152,${stateName},${peerStr},${pinStr},-29,${wifiState},${wifiIp},${self.wifiSaved ? 1 : 0},0,NONE,FFFF,NONE\r\nOK\r\n`
                                )
                            );
                        } else if (cmd.startsWith("AT+E5MODE=")) {
                            self.mode = cmd.slice("AT+E5MODE=".length).split(",")[0];
                            if (self.mode === "WIFI") self.wifiStatus = self.wifiStates[0];
                            self.enqueueRx(Buffer.from(`+E5MODE:${self.modeOverride || self.mode}\r\nOK\r\n`));
                        } else if (cmd === "AT+E5MODE?") {
                            self.enqueueRx(Buffer.from(`+E5MODE:${self.modeOverride || self.mode}\r\nOK\r\n`));
                        } else if (cmd === "AT+E5PEER?") {
                            self.enqueueRx(
                                Buffer.from(`+E5PEER:${self.peerOverride || self.pinnedMac || "ANY"}\r\nOK\r\n`)
                            );
                        } else if (cmd === "AT+E5PEER=UNPAIR") {
                            self.enqueueRx(Buffer.from("+E5PEER:ANY\r\nOK\r\n"));
                        } else if (cmd.startsWith("AT+E5PEER=")) {
                            const arg = cmd.slice("AT+E5PEER=".length);
                            const [peerPart] = arg.split(",");
                            self.pinnedMac = peerPart === "ANY" ? "" : peerPart;
                            self.enqueueRx(Buffer.from(`+E5PEER:${self.pinnedMac || "ANY"}\r\nOK\r\n`));
                        } else if (cmd === "AT+E5SCAN?") {
                            if (!self.scanEntries.length) {
                                self.enqueueRx(Buffer.from("+E5SCAN:NONE\r\nOK\r\n"));
                            } else {
                                const lines = self.scanEntries
                                    .map((e) => `+E5SCAN:${e.mac},${e.rssi},${e.pinnedTo || "ANY"},${e.ageMs}`)
                                    .join("\r\n");
                                self.enqueueRx(Buffer.from(`${lines}\r\nOK\r\n`));
                            }
                        } else if (cmd.startsWith("AT+E5SCAN=") && self.supportActiveScan) {
                            if (!self.scanEntries.length) {
                                self.enqueueRx(Buffer.from("+E5SCAN:NONE\r\nOK\r\n"));
                            } else {
                                const lines = self.scanEntries
                                    .map((e) => `+E5SCAN:${e.mac},${e.rssi},${e.pinnedTo || "ANY"},${e.ageMs}`)
                                    .join("\r\n");
                                self.enqueueRx(Buffer.from(`${lines}\r\nOK\r\n`));
                            }
                        } else if (cmd === "AT+E5VER?" && self.supportV2At) {
                            self.enqueueRx(Buffer.from("+E5VER:0.2.0,2,512,48,NONE,-29,007F,OFF,0,1b1e152\r\nOK\r\n"));
                        } else if (cmd.startsWith("AT+E5ID=") && self.supportV2At) {
                            self.enqueueRx(Buffer.from("OK\r\n"));
                        } else if (cmd === "AT+RST" && self.supportV2At) {
                            self.enqueueRx(Buffer.from("OK\r\n"));
                        } else if (cmd === "AT+E5WIFI?") {
                            const s = self.wifiStatus;
                            if (self.wifiPollIndex < self.wifiStates.length && s.state !== "OFF") {
                                self.wifiStatus = self.wifiStates[self.wifiPollIndex++];
                            }
                            const infoPart = self.wifiInfoLine ? `${self.wifiInfoLine}\r\n` : "";
                            self.enqueueRx(
                                Buffer.from(
                                    `+E5WIFI:${self.wifiStatus.state},${self.wifiStatus.ipv4},${self.wifiStatus.port}\r\n${infoPart}OK\r\n`
                                )
                            );
                        } else if (cmd.startsWith("AT+E5WIFI=")) {
                            self.lastWifiCommand = cmd;
                            self.wifiPollIndex = 0;
                            self.wifiStatus = self.wifiStates[0] || { state: "JOINING", ipv4: "0.0.0.0", port: 4441 };
                            self.enqueueRx(Buffer.from("OK\r\n"));
                        } else if (cmd === "AT+E5WIFI") {
                            self.wifiStatus = { state: "OFF", ipv4: "0.0.0.0", port: 4441 };
                            self.enqueueRx(Buffer.from("OK\r\n"));
                        } else if (cmd.startsWith("AT+E5BIN=")) {
                            const baud = Number(cmd.slice("AT+E5BIN=".length));
                            self.binaryMode = true;
                            self.enqueueRx(Buffer.from(`+E5BIN:OK,${baud},512\r\nOK\r\n`));
                        } else {
                            self.enqueueRx(Buffer.from("ERROR\r\n"));
                        }
                    }
                    return;
                }
                self.parser.push(data);
                let frame;
                while ((frame = self.parser.popFrame())) {
                    self.seenBinCmds.push({ msgType: frame.msgType, payload: Buffer.from(frame.payload) });
                    if (frame.msgType === BIN_CMD_PING) {
                        self.enqueueRx(encodeBinFrame(BIN_CMD_PING, frame.seq, self.statusPayload(), BIN_STATUS_OK));
                    } else if (frame.msgType === BIN_CMD_NEW_SESSION) {
                        self.enqueueRx(
                            encodeBinFrame(BIN_CMD_NEW_SESSION, frame.seq, frame.payload.subarray(0, 8), BIN_STATUS_OK)
                        );
                    } else if (frame.msgType === BIN_CMD_SET_MODE) {
                        if (frame.payload[0] !== BIN_MODE_UNPAIR) {
                            const names = ["IDLE", "WIRED", "SLE", "WIFI"];
                            if (names[frame.payload[0]]) self.mode = names[frame.payload[0]];
                        }
                        self.enqueueRx(
                            encodeBinFrame(BIN_CMD_SET_MODE, frame.seq, self.statusPayload(), BIN_STATUS_OK)
                        );
                    } else if (frame.msgType === BIN_CMD_SET_PEER) {
                        // Match firmware e528h_dap_bin.c exact wire layout:
                        // [pinned(u8), persist(u8)] for ANY (2 B) or [1, persist(u8), 6B MAC] (8 B).
                        if (frame.payload.length < 2) {
                            self.enqueueRx(
                                encodeBinFrame(BIN_CMD_SET_PEER, frame.seq, Buffer.alloc(0), BIN_STATUS_PARAM_ERR)
                            );
                            continue;
                        }
                        const pinned = frame.payload[0] !== 0;
                        const persist = frame.payload[1] !== 0;
                        if (pinned && frame.payload.length < 8) {
                            self.enqueueRx(
                                encodeBinFrame(BIN_CMD_SET_PEER, frame.seq, self.statusPayload(), BIN_STATUS_PARAM_ERR)
                            );
                            continue;
                        }
                        const macHex = pinned ? frame.payload.subarray(2, 8).toString("hex").toUpperCase() : "ANY";
                        self.lastSetPeer = { mac: macHex, persist, rawLen: frame.payload.length };
                        self.pinnedMac = pinned ? macHex : "";
                        if (self.pinnedMac && !self.forcePeerMacOnReady) self.peerMac = self.pinnedMac;
                        self.enqueueRx(
                            encodeBinFrame(BIN_CMD_SET_PEER, frame.seq, self.statusPayload(), BIN_STATUS_OK)
                        );
                    } else if (frame.msgType === BIN_CMD_IDENTIFY) {
                        self.enqueueRx(encodeBinFrame(BIN_CMD_IDENTIFY, frame.seq, Buffer.alloc(0), BIN_STATUS_OK));
                    } else if (frame.msgType === BIN_CMD_REBOOT) {
                        self.binaryMode = false;
                        self.enqueueRx(encodeBinFrame(BIN_CMD_REBOOT, frame.seq, Buffer.alloc(0), BIN_STATUS_OK));
                    } else if (frame.msgType === BIN_CMD_EXIT_BIN) {
                        self.binaryMode = false;
                        self.enqueueRx(encodeBinFrame(BIN_CMD_EXIT_BIN, frame.seq, Buffer.alloc(0), BIN_STATUS_OK));
                    }
                }
            },
            async readSome() {
                if (self.closed) return Buffer.alloc(0);
                if (self.rxChunks.length) return self.rxChunks.shift();
                return new Promise((resolve) => {
                    let done = false;
                    const waiter = (buf) => {
                        if (done) return;
                        done = true;
                        if (clock) clock.cancel(timer);
                        else clearTimeout(timer);
                        resolve(buf);
                    };
                    const onEmpty = () => {
                        if (done) return;
                        done = true;
                        const idx = self.rxWaiters.indexOf(waiter);
                        if (idx >= 0) self.rxWaiters.splice(idx, 1);
                        resolve(Buffer.alloc(0));
                    };
                    const timer = clock ? clock.schedule(onEmpty, 5) : setTimeout(onEmpty, 5);
                    self.rxWaiters.push(waiter);
                });
            },
            async readLine() {
                while (!self.closed) {
                    const nl = lineBuf.indexOf("\n");
                    if (nl >= 0) {
                        const line = lineBuf.slice(0, nl).trim();
                        lineBuf = lineBuf.slice(nl + 1);
                        return line;
                    }
                    const chunk = await this.readSome();
                    if (!chunk.length) return null;
                    lineBuf += chunk.toString("ascii");
                }
                return null;
            },
            async close() {
                self.closed = true;
                this.cancelIo();
            }
        };
    }
}

function startMockWifiNearDapServer({ serialText = "NEARDAP-E2826BF1714E" } = {}) {
    const memory = new Map([
        [0xe000ed00, 0x411fc271], // Cortex-M7 CPUID
        [0x5c001000, 0x10036450], // STM32H7 DBGMCU_IDCODE
        [0x20000000, 0x11223344]
    ]);
    let tar = 0;
    let streamRunning = false;
    let streamStopped = false;
    let streamClient = null;
    let streamSeq = 0;

    function buildBatchPayload(values) {
        const recordBytes = 2 + 4;
        const buf = Buffer.alloc(STREAM_BATCH_HDR_SIZE + values.length * recordBytes);
        buf[0] = STREAM_PROTO_VERSION;
        buf[1] = 0x01; // DELTA_TS
        buf.writeUInt16LE(1, 2);
        buf.writeUInt32LE(++streamSeq, 4);
        buf.writeUInt32LE((streamSeq - 1) * values.length, 8);
        buf.writeBigUInt64LE(1000000n + BigInt((streamSeq - 1) * values.length * 100), 12);
        buf.writeUInt16LE(values.length, 20);
        buf[22] = recordBytes;
        buf[23] = 1;
        let off = STREAM_BATCH_HDR_SIZE;
        for (let i = 0; i < values.length; i++) {
            buf.writeUInt16LE(i === 0 ? 0 : 100, off);
            off += 2;
            buf.writeUInt32LE(values[i] >>> 0, off);
            off += 4;
        }
        return buf;
    }

    function handleDap(req) {
        const cmd = req[0];
        if (cmd === 0x00) {
            const id = req[1];
            if (id === 0xff) {
                const rsp = Buffer.alloc(4);
                rsp[0] = 0x00;
                rsp[1] = 2;
                rsp.writeUInt16LE(512, 2);
                return rsp;
            }
            if (id === 0x03) {
                const txt = Buffer.from(`${serialText}\0`, "ascii");
                return Buffer.concat([Buffer.from([0x00, txt.length]), txt]);
            }
            return Buffer.from([0x00, 0x00]);
        }
        if (cmd === 0x02) return Buffer.from([0x02, 0x01]); // DAP_Connect -> SWD
        if (cmd === 0x03) return Buffer.from([0x03, 0x00]); // DAP_Disconnect
        if (cmd === 0x04 || cmd === 0x11 || cmd === 0x12 || cmd === 0x13) return Buffer.from([cmd, 0x00]);
        if (cmd === 0x05) {
            // DAP_Transfer
            const count = req[2];
            let idx = 3;
            const out = [0x05, count, 0x01]; // ACK OK
            for (let i = 0; i < count; i++) {
                const op = req[idx++];
                const isAp = (op & 0x01) !== 0;
                const isRead = (op & 0x02) !== 0;
                const reg = op & 0x0c;
                if (isRead) {
                    let val = 0;
                    if (!isAp && reg === 0x00)
                        val = 0x6ba02477; // DPIDR
                    else if (!isAp && reg === 0x04)
                        val = 0xf0000000; // CTRL/STAT powered up
                    else if (isAp && reg === 0x0c) {
                        val = memory.get(tar >>> 0) ?? 0;
                        tar = (tar + 4) >>> 0;
                    }
                    const tmp = Buffer.alloc(4);
                    tmp.writeUInt32LE(val >>> 0, 0);
                    out.push(...tmp);
                } else {
                    const val = req.readUInt32LE(idx);
                    idx += 4;
                    if (isAp && reg === 0x04) tar = val >>> 0;
                    else if (isAp && reg === 0x0c) {
                        memory.set(tar >>> 0, val >>> 0);
                        tar = (tar + 4) >>> 0;
                    }
                }
            }
            return Buffer.from(out);
        }
        if (cmd === 0x06) {
            // DAP_TransferBlock
            const count = req.readUInt16LE(2);
            const op = req[4];
            const isRead = (op & 0x02) !== 0;
            if (isRead) {
                const out = Buffer.alloc(4 + count * 4);
                out[0] = 0x06;
                out.writeUInt16LE(count, 1);
                out[3] = 0x01;
                for (let i = 0; i < count; i++) {
                    out.writeUInt32LE(memory.get(tar >>> 0) ?? 0, 4 + i * 4);
                    tar = (tar + 4) >>> 0;
                }
                return out;
            }
            for (let i = 0; i < count; i++) {
                memory.set(tar >>> 0, req.readUInt32LE(5 + i * 4) >>> 0);
                tar = (tar + 4) >>> 0;
            }
            const out = Buffer.alloc(4);
            out[0] = 0x06;
            out.writeUInt16LE(count, 1);
            out[3] = 0x01;
            return out;
        }
        return Buffer.from([cmd, 0x00]);
    }

    function handleStreamCtrl(req, socket) {
        const sub = req[0];
        if (sub === STREAM_SUBCMD_START) {
            streamRunning = true;
            const rsp = Buffer.alloc(STREAM_START_RSP_SIZE);
            rsp[0] = STREAM_SUBCMD_START;
            rsp[1] = STREAM_STATUS_OK;
            rsp[2] = 6; // recordBytes
            rsp.writeUInt16LE(3, 4); // samplesPerBatch
            rsp.writeUInt16LE(STREAM_BATCH_HDR_SIZE + 18, 6); // batchPayloadBytes
            rsp.writeUInt16LE(1, 8); // sessionId
            rsp.writeUInt32LE(0x6ba02477, 12); // dpidr
            rsp.writeUInt32LE(40000000, 16); // timerClockHz
            rsp.writeUInt32LE(40000, 20); // timerLoadTicks
            rsp.writeUInt32LE(1000 * 1000, 24); // actualRateMHz (1000 Hz * 1000)
            setTimeout(() => {
                if (streamRunning && !socket.destroyed) {
                    socket.write(encodeTcpDapPacket(buildBatchPayload([101, 202, 303]), TCP_STREAM_DATA_TYPE, 1));
                }
            }, 5);
            return rsp;
        }
        if (sub === STREAM_SUBCMD_STOP || sub === STREAM_SUBCMD_STATS) {
            if (sub === STREAM_SUBCMD_STOP) {
                streamRunning = false;
                streamStopped = true;
            }
            const rsp = Buffer.alloc(STREAM_STATS_RSP_SIZE);
            rsp[0] = sub;
            rsp[1] = STREAM_STATUS_OK;
            rsp[2] = streamRunning ? 1 : 0;
            rsp[3] = 1;
            rsp.writeUInt16LE(1, 4);
            rsp.writeUInt32LE(3, 8);
            rsp.writeUInt32LE(1, 16);
            rsp.writeUInt32LE(1, 20);
            rsp.writeUInt32LE(15, 40);
            return rsp;
        }
        return Buffer.from([sub, 1]);
    }

    const macMatch = /^NEARDAP-([0-9A-F]{12})$/i.exec(serialText || "");
    const localMac = macMatch ? macMatch[1].toUpperCase() : "E2826BF1714E";
    const server = net.createServer((socket) => {
        socket.setNoDelay(true);
        streamClient = socket;
        const parser = new TcpDapFrameParser();
        socket.on("data", (chunk) => {
            parser.push(chunk);
            let frame;
            while ((frame = parser.popFrame()) !== null) {
                if (frame.type === TCP_REQ_TYPE) {
                    const rsp = handleDap(frame.payload);
                    socket.write(encodeTcpDapPacket(rsp, TCP_RSP_TYPE));
                } else if (frame.type === TCP_STATUS_REQ_TYPE) {
                    const st = buildStatusBuf({
                        packetSize: 512,
                        localMac,
                        peerMac: "000000000000",
                        wifiState: 3,
                        wifiRssi: -48
                    });
                    socket.write(encodeTcpDapPacket(st, TCP_STATUS_RSP_TYPE));
                } else if (frame.type === TCP_STREAM_CTRL_REQ_TYPE) {
                    const rsp = handleStreamCtrl(frame.payload, socket);
                    socket.write(encodeTcpDapPacket(rsp, TCP_STREAM_CTRL_RSP_TYPE));
                }
            }
        });
    });

    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            resolve({
                port: typeof addr === "object" && addr ? addr.port : 0,
                memory,
                wasStreamStopped: () => streamStopped,
                dropClient: () => streamClient?.destroy(),
                close: () =>
                    new Promise((done) => {
                        streamClient?.destroy();
                        server.close(() => done());
                    })
            });
        });
    });
}

(async () => {
    await scenario(
        "Protocol parsers handle 54-byte v3 status, CONNECTING state, peer/Wi-Fi validation, and TCP frames",
        () => {
            assert.strictEqual(BIN_LINK_STATES[6], "CONNECTING");
            const ext = parseBinStatus(buildStatusBuf({ flags: 0xcf, linkState: 6, pinnedMac: "E2826BF1714E" }));
            assert.strictEqual(ext.linkState, "CONNECTING");
            assert.strictEqual(ext.peerPinned, true);
            assert.strictEqual(ext.pinnedMac, "E2826BF1714E");

            const legacyV2 = buildStatusBuf({ protoVer: 2 });
            assert.throws(() => parseBinStatus(legacyV2), { code: "NEARDAP_FIRMWARE_UPGRADE_REQUIRED" });

            assert.strictEqual(normalizeNearDapPeer(""), "");
            assert.strictEqual(normalizeNearDapPeer(" any "), "ANY");
            assert.strictEqual(normalizeNearDapPeer("e2:82:6b:f1:71:4e"), "E2826BF1714E");
            assert.strictEqual(normalizeNearDapPeer("E2-82-6B-F1-71-4E"), "E2826BF1714E");
            assert.throws(() => normalizeNearDapPeer("000000000000"), { code: "NEARDAP_PEER_INVALID" });
            assert.throws(() => normalizeNearDapPeer("01:22:33:44:55:66"), { code: "NEARDAP_PEER_INVALID" });
            assert.throws(() => normalizeNearDapPeer("ZZZZ"), { code: "NEARDAP_PEER_INVALID" });

            assert.strictEqual(parseNearDapWifiHost(""), null);
            assert.deepStrictEqual(parseNearDapWifiHost("192.168.1.50"), {
                host: "192.168.1.50",
                port: DEFAULT_WIFI_PORT,
                address: "192.168.1.50",
                canonical: "192.168.1.50:4441"
            });
            assert.deepStrictEqual(parseNearDapWifiHost("tcp://192.168.1.50:5555"), {
                host: "192.168.1.50",
                port: 5555,
                address: "192.168.1.50:5555",
                canonical: "192.168.1.50:5555"
            });
            assert.deepStrictEqual(parseNearDapWifiHost("[::1]:4441"), {
                host: "::1",
                port: 4441,
                address: "::1",
                canonical: "[::1]:4441"
            });
            assert.throws(() => parseNearDapWifiHost("0.0.0.0"), { code: "NEARDAP_WIFI_HOST_INVALID" });
            assert.throws(() => parseNearDapWifiHost("192.168.1.50:0"), { code: "NEARDAP_WIFI_HOST_INVALID" });
            assert.throws(() => parseNearDapWifiHost("bad host"), { code: "NEARDAP_WIFI_HOST_INVALID" });

            const stat = parseAtStatLine(
                "+E5STAT:SLE,E2BB006329A6,0.4.0,1b1e152,CONNECTING,E2826BF1714E,ANY,-38,OFF,0.0.0.0,0,0,NONE,FFFF,NONE"
            );
            assert.strictEqual(stat.boardMode, "SLE");
            assert.strictEqual(stat.linkState, "CONNECTING");
            assert.strictEqual(stat.localMac, "E2BB006329A6");
            assert.strictEqual(stat.peerMac, "E2826BF1714E");
            assert.deepStrictEqual(parseAtPeerLine("+E5PEER:ANY"), { pinned: false, peerMac: "" });
            assert.deepStrictEqual(parseAtPeerLine("+E5PEER:E2826BF1714E"), { pinned: true, peerMac: "E2826BF1714E" });
            assert.deepStrictEqual(parseAtScanLine("+E5SCAN:NONE"), { none: true });
            assert.deepStrictEqual(parseAtScanLine("+E5SCAN:E2826BF1714E,-48,E2BB006329A6,120"), {
                none: false,
                mac: "E2826BF1714E",
                rssi: -48,
                pinnedTo: "E2BB006329A6",
                ageMs: 120
            });
            assert.deepStrictEqual(parseAtWifiLine("+E5WIFI:READY,192.168.1.50,4441"), {
                state: "READY",
                ipv4: "192.168.1.50",
                port: 4441
            });

            const tcpParser = new TcpDapFrameParser();
            const combined = Buffer.concat([
                encodeTcpDapPacket(Buffer.from([0x00, 0x01, 0x02]), TCP_RSP_TYPE, 0),
                encodeTcpDapPacket(Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]), TCP_STREAM_DATA_TYPE, 0x42)
            ]);
            tcpParser.push(combined.subarray(0, 5));
            assert.strictEqual(tcpParser.popFrame(), null);
            tcpParser.push(combined.subarray(5));
            const f1 = tcpParser.popFrame();
            const f2 = tcpParser.popFrame();
            assert.strictEqual(f1.type, TCP_RSP_TYPE);
            assert.deepStrictEqual(f1.payload, Buffer.from([0x00, 0x01, 0x02]));
            assert.strictEqual(f2.type, TCP_STREAM_DATA_TYPE);
            assert.strictEqual(f2.flags, 0x42);
            assert.deepStrictEqual(f2.payload, Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]));

            const badParser = new TcpDapFrameParser();
            badParser.push(Buffer.from("BAD!0000"));
            assert.throws(() => badParser.popFrame(), { code: "NEARDAP_PROTOCOL" });
        }
    );

    await scenario(
        "NearDapTransport applies explicit SLE peer pinning, unpair, self-MAC check, and mismatch guard",
        async () => {
            const board = new FakeSerialBoard({ binaryMode: true, localMac: "E2BB006329A6", peerMac: "E2826BF1714E" });
            const transport = new NearDapTransport({
                port: "COM17",
                wireless: true,
                peer: "E2:82:6B:F1:71:4E",
                peerSave: true,
                unpair: true,
                portFactory: async () => board.createPort()
            });
            const status = await transport.open();
            assert.strictEqual(status.peerMac, "E2826BF1714E");
            assert.deepStrictEqual(board.lastSetPeer, { mac: "E2826BF1714E", persist: true, rawLen: 8 });
            const setPeerCmd = board.seenBinCmds.find((c) => c.msgType === BIN_CMD_SET_PEER);
            assert.ok(setPeerCmd);
            assert.deepStrictEqual(
                setPeerCmd.payload,
                Buffer.concat([Buffer.from([1, 1]), Buffer.from("E2826BF1714E", "hex")])
            );
            // Clearing pin ("ANY") with persist=true sends exact 2-byte firmware payload [0, 1].
            await transport.setPeer("ANY", true);
            assert.deepStrictEqual(board.lastSetPeer, { mac: "ANY", persist: true, rawLen: 2 });
            const clearCmd = board.seenBinCmds.filter((c) => c.msgType === BIN_CMD_SET_PEER).at(-1);
            assert.deepStrictEqual(clearCmd.payload, Buffer.from([0, 1]));
            assert.ok(
                board.seenBinCmds.some((c) => c.msgType === BIN_CMD_SET_MODE && c.payload[0] === BIN_MODE_UNPAIR)
            );
            await transport.close();

            // Already-pinned & connected peer skips redundant BIN_CMD_SET_PEER when peerSave is false
            const matchedBoard = new FakeSerialBoard({
                binaryMode: true,
                localMac: "E2BB006329A6",
                peerMac: "E2826BF1714E",
                pinnedMac: "E2826BF1714E"
            });
            const matchedTransport = new NearDapTransport({
                port: "COM17",
                wireless: true,
                peer: "E2826BF1714E",
                peerSave: false,
                portFactory: async () => matchedBoard.createPort()
            });
            await matchedTransport.open();
            assert.strictEqual(matchedBoard.lastSetPeer, null);
            assert.strictEqual(
                matchedBoard.seenBinCmds.some((c) => c.msgType === BIN_CMD_SET_PEER),
                false
            );
            await matchedTransport.close();

            // Self-MAC rejected before sending SET_PEER
            const selfBoard = new FakeSerialBoard({ binaryMode: true, localMac: "E2BB006329A6" });
            const selfTransport = new NearDapTransport({
                port: "COM17",
                wireless: true,
                peer: "E2BB006329A6",
                portFactory: async () => selfBoard.createPort()
            });
            await assert.rejects(selfTransport.open(), { code: "NEARDAP_PEER_INVALID" });

            // Wrong connected peer rejected with NEARDAP_PEER_MISMATCH
            const mismatchBoard = new FakeSerialBoard({
                binaryMode: true,
                localMac: "E2BB006329A6",
                forcePeerMacOnReady: "AABBCCDDEEFF"
            });
            const mismatchTransport = new NearDapTransport({
                port: "COM17",
                wireless: true,
                peer: "E2826BF1714E",
                portFactory: async () => mismatchBoard.createPort()
            });
            await assert.rejects(mismatchTransport.open(), {
                code: "NEARDAP_PEER_MISMATCH",
                i18nKey: "neardap.peerMismatch"
            });
        }
    );

    await scenario("Near-DAP verifies the board's own pin without writing a workspace peer to the board", async () => {
        const board = new FakeSerialBoard({
            binaryMode: true,
            pinnedMac: "E2826BF1714E",
            forcePeerMacOnReady: "AABBCCDDEEFF"
        });
        const transport = new NearDapTransport({
            port: "COM17",
            wireless: true,
            portFactory: async () => board.createPort()
        });
        await assert.rejects(transport.open(), { code: "NEARDAP_PEER_MISMATCH" });
        assert.strictEqual(board.lastSetPeer, null);
    });

    await scenario("Board replacement stops serial and Wi-Fi operations before DAP access", async () => {
        const { withNearDapFlashEndpoint } = require("../src/nearDapFlash");
        const board = new FakeSerialBoard({ binaryMode: true, localMac: "E2BB006329A6" });
        const transport = new NearDapTransport({
            port: "COM17",
            expectedLocalMac: "E2826BF1714E",
            peer: "122233445566",
            portFactory: async () => board.createPort()
        });
        await assert.rejects(transport.open(), { code: "NEARDAP_BOARD_CHANGED" });
        assert.equal(board.lastSetPeer, null);
        const server = await startMockWifiNearDapServer();
        try {
            const options = {
                mode: "wifi",
                wifiHost: "127.0.0.1",
                wifiPort: server.port,
                expectedLocalMac: "E2BB006329A6"
            };
            await assert.rejects(
                withNearDapFlashEndpoint(options, () => assert.fail("Unexpected flash")),
                { code: "NEARDAP_BOARD_CHANGED" }
            );
            await withNearDapFlashEndpoint({ ...options, expectedLocalMac: "E2826BF1714E" }, (endpoint) => {
                assert.equal(endpoint.status.localMac, "E2826BF1714E");
                assert.notEqual(endpoint.port, server.port);
            });
        } finally {
            await server.close();
        }
    });

    await scenario("Wi-Fi menu and stale serial actions never fall through to the only other USB probe", async () => {
        const fixture = createFixture();
        const board = {
            port: "COM2",
            boardMode: "WIFI",
            wifiSaved: true,
            localMac: "E2BB006329A6",
            wifiEndpoint: "192.0.2.2:4441"
        };
        let calls = 0,
            title = "";
        const host = {
            _context: {
                workspaceState: { get: (k) => fixture.state.get(k), update: async (k, v) => fixture.state.set(k, v) }
            },
            _probeCoordinator: new ProbeCoordinator(),
            _assertConnectionEditable() {},
            _t: (key, p) => p?.target || key
        };
        fixture.state.set("mcu.nearDapSelection", {
            mode: "wifi",
            wifiHost: "192.0.2.1:4441",
            wifiMac: "E2826BF1714E"
        });
        fixture.vscode.window = {
            showQuickPick: async (items, opts) => {
                title = opts.title;
                assert.strictEqual(
                    items.find((i) => i.kind === "stopWifi"),
                    undefined
                );
                assert.ok(items.find((i) => i.kind === "wifi")?.label.startsWith("$(rss) "));
                return items.find((i) => i.kind === "reboot");
            }
        };
        const actions = new NearDapActions(host, {
            vscode: fixture.vscode,
            scanSerialBoards: async () => [board],
            control: { rebootNearDapBoard: async () => calls++ }
        });
        assert.equal(await actions.configureConnection({ mac: "E2826BF1714E", endpoint: "192.0.2.1:4441" }), null);
        await assert.rejects(actions.rebootBoard({ preferredPort: "COM1", expectedMac: "E2826BF1714E" }), {
            code: "NEARDAP_BOARD_CHANGED"
        });
        assert.equal(calls, 0);
        await actions.configureConnection({ mac: board.localMac, port: board.port, endpoint: board.wifiEndpoint });
        assert.match(title, /192\.0\.2\.2/);
        assert.equal(calls, 1);
        assert.equal(fixture.state.get("mcu.nearDapSelection").mode, "wifi");
        fixture.dispose();
    });

    await scenario("NearDapWifiTransport and NearDapSamplingSession stream over loopback TCP", async () => {
        const server = await startMockWifiNearDapServer({ serialText: "NEARDAP-E2826BF1714E" });
        try {
            const received = [];
            let disconnectedErr = null;
            const session = new NearDapSamplingSession(
                {
                    mode: "wifi",
                    wifiHost: "127.0.0.1",
                    wifiPort: server.port,
                    target: "stm32h7x.cfg",
                    clockHz: 8000000
                },
                {
                    onSampleFrames: (frames) => received.push(...frames),
                    onDisconnect: (err) => {
                        disconnectedErr = err;
                    }
                }
            );
            session.setSamplingPlan(
                {
                    graphItems: [{ name: "speed", address: 0x20000000, size: 4, type: "uint32_t" }],
                    sidebarItems: [],
                    graphIntervalMs: 1
                },
                { graphNames: ["speed"], sidebarNames: [] }
            );
            session.setSamplingEnabled(true);
            await session.start();
            assert.ok(session.transport instanceof NearDapWifiTransport);
            assert.strictEqual(session.transport.serialNumber, "NEARDAP-E2826BF1714E");
            assert.strictEqual(session.transport.targetMac, "E2826BF1714E");

            await waitFor(() => received.length >= 3, "expected >=3 Wi-Fi streamed frames");
            assert.ok(received.length >= 3, `expected >=3 Wi-Fi streamed frames, got ${received.length}`);
            assert.strictEqual(received[0].samples[0].bytes.readUInt32LE(0), 101);
            assert.strictEqual(received[2].samples[0].bytes.readUInt32LE(0), 303);

            // No access token, pairing or authentication exchange is needed for LAN read/write.
            const item = { name: "scratch", address: 0x20000100, size: 4 };
            const result = await session.writeAndVerify([{ ...item, bytes: Buffer.from([42, 0, 0, 0]) }]);
            assert.strictEqual(result.after[0].bytes.readUInt32LE(0), 42);
            assert.strictEqual((await session.readOnce([item]))[0].bytes.readUInt32LE(0), 42);
            const chip = await session.readChipInfo();
            assert.strictEqual(chip.probeName, "Near-DAP (Wi-Fi)");

            const st = session.stats();
            assert.strictEqual(st.nearDapLink.mode, "wifi");
            assert.strictEqual(st.nearDapLink.wifiHost, "127.0.0.1");
            assert.strictEqual(st.nearDapLink.wifiPort, server.port);
            assert.ok(st.telemetryMetrics.some((m) => m.id === "link" && m.value === `Wi-Fi 127.0.0.1:${server.port}`));

            assert.strictEqual(await session.stop(), true);
            assert.strictEqual(server.wasStreamStopped(), true);
            assert.strictEqual(disconnectedErr, null);

            // Verify unexpected server drop surfaces via onDisconnect
            let dropErr = null;
            const dropSession = new NearDapSamplingSession(
                { mode: "wifi", wifiHost: "127.0.0.1", wifiPort: server.port },
                {
                    onDisconnect: (err) => {
                        dropErr = err;
                    }
                }
            );
            await dropSession.start();
            server.dropClient();
            await waitFor(() => Boolean(dropErr), "expected NEARDAP_IO on server drop");
            assert.ok(dropErr && dropErr.code === "NEARDAP_IO");
            await dropSession.stop();
        } finally {
            await server.close();
        }
    });

    await scenario(
        "nearDapControl handles binary exit, AT scan/pin/unpair, LAN IP detection, and Wi-Fi provisioning",
        async () => {
            const board = new FakeSerialBoard({
                binaryMode: true,
                mode: "SLE",
                localMac: "E2BB006329A6",
                scanEntries: [
                    { mac: "E2826BF1714E", rssi: -55, pinnedTo: "", ageMs: 80 },
                    { mac: "A4C138001122", rssi: -42, pinnedTo: "E2BB006329A6", ageMs: 40 }
                ]
            });
            const clock = createFastClock();
            const portFactory = async (_port, _baud, opts) => board.createPort(opts);

            const info = await readNearDapBoardInfo("COM17", { portFactory, clock });
            assert.strictEqual(info.localMac, "E2BB006329A6");
            assert.ok(
                board.seenBinCmds.some((c) => c.msgType === BIN_CMD_EXIT_BIN),
                "exits active binary mode first"
            );

            const scan = await scanNearDapTargets("COM17", { portFactory, clock, scanWindowMs: 0 });
            assert.strictEqual(scan.targets.length, 2);
            assert.strictEqual(scan.targets[0].mac, "A4C138001122", "sorted by strongest RSSI first");
            assert.strictEqual(scan.targets[0].pinnedTo, "E2BB006329A6");

            const pinned = await configureNearDapPeer("COM17", "E2:82:6B:F1:71:4E", {
                portFactory,
                clock
            });
            assert.strictEqual(pinned.peerPinned, true);
            assert.strictEqual(pinned.pinnedMac, "E2826BF1714E");
            assert.ok(board.seenAtCmds.includes("AT+E5PEER=E2826BF1714E"));

            await assert.rejects(configureNearDapPeer("COM17", "E2BB006329A6", { portFactory, clock }), {
                code: "NEARDAP_PEER_INVALID"
            });

            await unpairNearDapBoard("COM17", { portFactory, clock });
            assert.ok(board.seenAtCmds.includes("AT+E5PEER=UNPAIR"));

            assert.throws(() => validateWifiProvisionParams({ ssid: "", password: "password123" }), {
                code: "NEARDAP_WIFI_PARAM_INVALID"
            });
            assert.strictEqual(validateWifiProvisionParams({ ssid: "OpenCafe", password: "" }).isOpen, true);
            assert.throws(() => validateWifiProvisionParams({ ssid: "Lab", password: "Z".repeat(64) }), {
                code: "NEARDAP_WIFI_PARAM_INVALID"
            });

            // Open AP provisioning sends AT+E5WIFI=<ssidHex>,OPEN
            const openRes = await configureNearDapWifi(
                "COM17",
                { ssid: "OpenLab", password: "" },
                { portFactory, clock, pollIntervalMs: 5 }
            );
            assert.strictEqual(openRes.state, "READY");
            assert.strictEqual(
                board.lastWifiCommand,
                `AT+E5WIFI=${Buffer.from("OpenLab").toString("hex").toUpperCase()},OPEN,SAVE`
            );

            await configureNearDapWifi(
                "COM17",
                { ssid: "OpenLab", password: "", persist: false },
                { portFactory, clock, pollIntervalMs: 5 }
            );
            assert.ok(board.lastWifiCommand.endsWith(",OPEN"));
            const statesSeen = [];
            const wifiRes = await configureNearDapWifi(
                "COM17",
                { ssid: "Lab-2.4G", password: "secret-password" },
                {
                    portFactory,
                    clock,
                    pollIntervalMs: 5,
                    onProgress: (s) => statesSeen.push(s.state)
                }
            );
            assert.strictEqual(wifiRes.state, "READY");
            assert.strictEqual(wifiRes.host, "192.168.1.50:4441");
            assert.deepStrictEqual(statesSeen, ["JOINING", "DHCP", "READY"]);
            assert.strictEqual(
                board.lastWifiCommand,
                `AT+E5WIFI=${Buffer.from("Lab-2.4G").toString("hex").toUpperCase()},${Buffer.from("secret-password").toString("hex").toUpperCase()},SAVE`
            );
        }
    );

    await scenario(
        "Mode selection verifies identity and readback and resumes Wi-Fi without a new password",
        async () => {
            const board = new FakeSerialBoard();
            const options = {
                portFactory: async (_port, _baud, opts) => board.createPort(opts),
                clock: createFastClock(),
                expectedLocalMac: board.localMac
            };
            await assert.rejects(selectNearDapMode("COM17", "SLE", { ...options, expectedLocalMac: board.peerMac }), {
                code: "NEARDAP_BOARD_CHANGED"
            });
            await assert.rejects(selectNearDapMode("COM17", "HOST", options), { code: "NEARDAP_INVALID_ARG" });
            assert.ok(!board.seenAtCmds.some((cmd) => cmd.startsWith("AT+E5MODE=")));
            for (const mode of ["IDLE", "WIRED", "SLE"]) {
                await selectNearDapMode("COM17", mode, options);
                assert.ok(board.seenAtCmds.includes("AT+E5MODE=" + mode));
            }
            const result = await selectNearDapMode("COM17", "WIFI", options);
            assert.equal(result.host, "192.168.1.50:4441");
            assert.equal(board.lastWifiCommand, "");
            board.modeOverride = "WIRED";
            await assert.rejects(selectNearDapMode("COM17", "SLE", options), { code: "NEARDAP_STATUS" });
            board.modeOverride = "";
            board.peerOverride = "ANY";
            await assert.rejects(configureNearDapPeer("COM17", board.peerMac, { ...options, switchToSle: true }), {
                i18nKey: "neardap.pinFailed"
            });
        }
    );

    await scenario("A saved network survives an unavailable AP while the board retries", async () => {
        const board = new FakeSerialBoard({
            wifiStates: [{ state: "RETRY", ipv4: "0.0.0.0", port: 4441 }],
            wifiInfoLine: "+E5WIFIINFO:AP_NOT_FOUND,0,0,0.0.0.0,0,0,1"
        });
        await assert.rejects(
            configureNearDapWifi(
                "COM17",
                { ssid: "Lab", password: "password123", persist: true },
                { clock: createFastClock(), portFactory: async (_port, _baud, opts) => board.createPort(opts) }
            ),
            { code: "NEARDAP_WIFI_AP_NOT_FOUND" }
        );
        assert.ok(!board.seenAtCmds.includes("AT+E5WIFI"));
    });

    await scenario("Near-DAP refuses a changed serial board and stops provisioning on cancellation", async () => {
        const board = new FakeSerialBoard();
        const clock = createFastClock();
        const portFactory = async (_port, _baud, opts) => board.createPort(opts);
        const params = { ssid: "Lab", password: "password123" };
        await assert.rejects(
            configureNearDapPeer("COM17", "E2826BF1714E", { portFactory, clock, expectedLocalMac: "A4C138001122" }),
            { code: "NEARDAP_BOARD_CHANGED" }
        );
        assert.ok(!board.seenAtCmds.some((command) => command.startsWith("AT+E5PEER=")));
        await assert.rejects(
            configureNearDapWifi("COM17", params, { portFactory, clock, expectedLocalMac: "A4C138001122" }),
            {
                code: "NEARDAP_BOARD_CHANGED"
            }
        );
        assert.strictEqual(board.lastWifiCommand, "");

        const abort = new AbortController();
        await assert.rejects(
            configureNearDapWifi("COM17", params, {
                portFactory,
                clock,
                signal: abort.signal,
                onProgress: () => abort.abort()
            }),
            { code: "NEARDAP_CANCELLED" }
        );
        assert.strictEqual(board.wifiStatus.state, "OFF");
        assert.ok(board.seenAtCmds.includes("AT+E5WIFI"));
        assert.equal(board.closed, true);
    });

    await scenario(
        "Near-DAP backend activates Wi-Fi mode without serial transport and renders cleanly in sidebar",
        async () => {
            const cfgMap = new Map([
                ["nearDap.mode", "wifi"],
                ["nearDap.wifiHost", "192.168.1.50:4441"],
                ["nearDap.port", "COM17"]
            ]);
            const mockVscode = {
                ConfigurationTarget: { Workspace: 2 },
                workspace: {
                    getConfiguration: () => ({
                        get: (k, fb) => (cfgMap.has(k) ? cfgMap.get(k) : fb),
                        update: async (k, v) => cfgMap.set(k, v)
                    })
                }
            };
            const backend = createNearDapBackend(
                { _context: { workspaceState: { get: () => "stm32h7x.cfg" } } },
                { vscode: mockVscode, isSerialAvailable: () => false }
            );
            assert.strictEqual(
                backend.facets.sampling.isAvailable(),
                true,
                "Wi-Fi mode works without serial transport"
            );
            const endpoints = await backend.facets.discovery.discoverEndpoints();
            assert.strictEqual(endpoints.length, 1);
            assert.strictEqual(endpoints[0].transportKind, "tcp");
            assert.strictEqual(endpoints[0].endpoint, "tcp:192.168.1.50:4441");

            const opts = await backend.facets.sampling.prepareOptions({ intervalMs: 1 });
            assert.strictEqual(opts.mode, "wifi");
            assert.strictEqual(opts.port, "");
            assert.strictEqual(opts.wifiHost, "192.168.1.50");
            assert.strictEqual(opts.wifiPort, 4441);
            assert.strictEqual(backend.isConnectionCurrent({ options: opts }), true);
            cfgMap.set("nearDap.wifiHost", "192.168.1.99:4441");
            assert.strictEqual(backend.isConnectionCurrent({ options: opts }), false);

            // Sidebar configuration renders Near-DAP Wi-Fi field via generic configFields without requiring debugger .cfg
            const dom = new JSDOM(
                `<details id="mcuConfigSection">
                <summary><span id="mcuConfigSummary"></span></summary>
                <div class="auto-row"><small></small></div>
                <div class="tree">
                    <button data-command="mcu-vscode.selectBackend"><span class="row-copy"><small>OpenOCD</small></span></button>
                    <button data-command="mcu-vscode.selectElf"><span class="row-copy"><small>app.elf</small></span></button>
                    <div class="debugger-config-row" data-command="mcu-vscode.selectDebugger"><span class="row-copy"><small data-i18n="common.notSelected">Not selected</small></span></div>
                    <button data-command="mcu-vscode.selectMcuCore"><span class="row-copy"><small>stm32h7x.cfg</small></span></button>
                    <button data-command="mcu-vscode.selectProbeRsChip"><span class="row-copy"><small></small></span></button>
                </div>
            </details>`,
                { runScripts: "dangerously" }
            );
            dom.window.eval(
                fs.readFileSync(path.resolve(__dirname, "../src/webview/sidebar/configuration.js"), "utf8")
            );
            const cfgUi = dom.window.EmberProbeSidebarConfiguration.create({
                document: dom.window.document,
                t: (k) => k,
                setNotice: () => {},
                clearNotice: () => {}
            });
            cfgUi.renderBackend({
                backend: "near-dap",
                displayName: "Near-DAP",
                hideDebuggerRow: true,
                configFields: [
                    {
                        id: "mcu",
                        labelKey: "sb.selectMcu",
                        value: "stm32h7x.cfg",
                        required: true,
                        selectCommand: "mcu-vscode.selectMcuCore"
                    }
                ],
                capabilities: {}
            });
            assert.strictEqual(
                dom.window.document.querySelector('[data-command="mcu-vscode.selectBackend"] small').textContent,
                "Near-DAP"
            );
            assert.strictEqual(dom.window.document.querySelector(".debugger-config-row").hidden, true);
            assert.strictEqual(dom.window.document.querySelector(".dynamic-config-field"), null);
            assert.strictEqual(cfgUi.incomplete(), false);
            assert.ok(dom.window.document.getElementById("mcuConfigSummary").textContent.includes("STM32H7x"));

            // ConnectedProbes marks Wi-Fi Near-DAP card as selected when backend === "near-dap"
            cfgMap.set("backend", "near-dap");
            cfgMap.set("nearDap.wifiHost", "192.168.1.50:4441");
            const vscodeMock = {
                ConfigurationTarget: { Workspace: 2 },
                workspace: {
                    getConfiguration: () => ({
                        get: (k, fb) => (cfgMap.has(k) ? cfgMap.get(k) : fb),
                        update: async (k, v) => cfgMap.set(k, v)
                    })
                },
                window: {
                    showInformationMessage: () => {},
                    showWarningMessage: async () => {}
                }
            };
            const Provider = loadProvider(vscodeMock);
            const provider = Object.create(Provider.prototype);
            const state = new Map([["mcu.debugger", "stlink.cfg"]]);
            provider._context = {
                workspaceState: {
                    get: (k) => state.get(k),
                    update: async (k, v) => (v === undefined ? state.delete(k) : state.set(k, v))
                }
            };
            const wifiRegistry = new BackendRegistry();
            wifiRegistry.register(
                createNearDapBackend(provider, { vscode: vscodeMock, isSerialAvailable: () => false })
            );
            provider._backendRegistry = wifiRegistry;
            provider._backendRouter = new BackendRouter({
                registry: wifiRegistry,
                getConfig: () => vscodeMock.workspace.getConfiguration("emberprobe")
            });
            provider._samplingConfiguration = new SamplingConfiguration({ host: provider, vscode: vscodeMock });
            provider._webviewView = { webview: { postMessage: () => {} } };
            provider._t = (k) => k;
            provider._assertConnectionEditable = () => {};
            provider.connectionConfigurationChanged = () => {};
            provider._showDebuggerConfig = async () => {};
            provider.updateView = async () => {};
            provider._probeDriverService = { reconcileInventory: async (v) => v };
            provider._connectedProbes.inventoryService = new ProbeInventoryService({
                listProbes: async () => ({ available: true, devices: [] }),
                reconcile: (v) => v,
                platform: "win32",
                arch: "x64"
            });
            provider._probeConnectionService = new ProbeConnectionService({
                getConfig: () => Object.fromEntries(cfgMap),
                getSuccessfulConnection: () => provider._connectedProbes.selection().get(),
                saveSuccessfulConnection: (v) =>
                    v === undefined
                        ? provider._connectedProbes.selection().clear()
                        : provider._connectedProbes.selection().set(v)
            });

            const wifiView = await provider._connectedProbes.refresh();
            // No ghost card fabricated from saved Wi-Fi settings before a real board responds.
            assert.strictEqual(
                wifiView.devices.some((d) => d.id === "neardap:wifi:192.168.1.50:4441"),
                false
            );
            const setupCard = wifiView.devices.find((d) => d.id === "neardap:setup");
            assert.ok(setupCard && !setupCard.selected && !setupCard.selectable);
        }
    );

    await scenario("The Wi-Fi picker supports hidden networks and cancellation", async () => {
        const fixture = createFixture();
        fixture.vscode.window = {};
        const actions = new NearDapActions(
            { _t: (key) => key },
            {
                vscode: fixture.vscode,
                control: { scanWifiNetworks: async () => [{ ssid: "Visible", signal: 70, connected: false }] }
            }
        );
        fixture.vscode.window.showQuickPick = async () => undefined;
        assert.strictEqual(await actions._pickWifiSsid(), undefined);
        fixture.vscode.window.showQuickPick = async (items) => items.find((i) => i.label === "neardap.wifiManualSsid");
        fixture.vscode.window.showInputBox = async () => "Hidden";
        assert.strictEqual(await actions._pickWifiSsid(), "Hidden");

        const warnings = [];
        const deniedActions = new NearDapActions(
            { _t: (key) => key },
            {
                vscode: {
                    window: {
                        showWarningMessage: (msg) => warnings.push(msg),
                        showInputBox: async () => "ManualAfterDenied"
                    }
                },
                control: {
                    scanWifiNetworks: async ({ onFailure } = {}) => {
                        onFailure?.("location_denied");
                        return [];
                    }
                }
            }
        );
        assert.strictEqual(await deniedActions._pickWifiSsid(), "ManualAfterDenied");
        assert.deepStrictEqual(warnings, ["neardap.wifiLocationDenied"]);
    });

    await scenario("NearDapActions executes mutual SLE pairing and one-click serial Wi-Fi provisioning", async () => {
        const fixture = createFixture();

        fixture.settings.set("nearDap.peer", "A4C138001122");
        fixture.settings.set("nearDap.peerSave", true);
        const infos = [];
        const peerCalls = [];
        const readbacks = [];
        const quickPickQueue = [];
        const inputQueue = [];

        fixture.vscode.window = {
            showQuickPick: async (items) => {
                const selector = quickPickQueue.shift();
                return typeof selector === "function" ? selector(items) : items[0];
            },
            showInputBox: async () => inputQueue.shift(),
            withProgress: async (_opts, task) =>
                task({ report() {} }, { isCancellationRequested: false, onCancellationRequested() {} }),
            showInformationMessage: (msg) => infos.push(msg),
            showWarningMessage: (msg) => infos.push(msg)
        };

        const serialBoards = [
            formatNearDapDevice({ port: "COM17", boardMode: "SLE", localMac: "E2BB006329A6", linkState: "SCAN" }),
            formatNearDapDevice({
                port: "COM18",
                boardMode: "SLE",
                localMac: "E2826BF1714E",
                linkState: "ADV",
                features: 0xffff
            })
        ];
        const coordinator = new ProbeCoordinator();
        const host = {
            _context: fixture.context,
            _t: (k) => k,
            _assertConnectionEditable() {},
            _probeCoordinator: coordinator,
            _connectedProbes: {
                refresh: async () => {}
            },
            connectionConfigurationChanged() {},
            updateView: async () => {}
        };
        const actions = new NearDapActions(host, {
            vscode: fixture.vscode,
            scanSerialBoards: async () => serialBoards,
            recordBoard: (info) => readbacks.push(info),
            control: {
                selectNearDapMode: async (port, mode) => {
                    assert.equal(mode, "WIRED");
                    return { port, boardMode: "WIRED", localMac: "E2826BF1714E", features: 0xffff };
                },
                scanWifiNetworks: async () => [{ ssid: "MyLab-2.4G", signal: 87, connected: true }],
                readNearDapBoardInfo: async (port) => ({
                    port,
                    boardMode: "SLE",
                    features: 0xffff,
                    localMac: port === "COM17" ? "E2BB006329A6" : "E2826BF1714E",
                    peerMac: "",
                    peerPinned: false,
                    pinnedMac: ""
                }),
                scanNearDapTargets: async () => ({
                    board: { port: "COM17", localMac: "E2BB006329A6" },
                    targets: [{ mac: "E2826BF1714E", rssi: -45, pinnedTo: "", ageMs: 50 }]
                }),
                configureNearDapPeer: async (port, peer, opts) => {
                    assert.ok(coordinator.isActive("backendSetup"));
                    if (peer !== "ANY") assert.strictEqual(opts.switchToSle, true);
                    peerCalls.push({ port, peer, switchToSle: opts.switchToSle === true });
                    return {
                        port,
                        boardMode: "SLE",
                        localMac: port === "COM17" ? "E2BB006329A6" : "E2826BF1714E",
                        pinnedMac: peer === "ANY" ? "" : peer,
                        peerPinned: peer !== "ANY"
                    };
                },
                unpairNearDapBoard: async (port) => ({ port, boardMode: "SLE", localMac: "E2BB006329A6" }),
                configureNearDapWifi: async (_port, params, opts) => {
                    assert.throws(() => coordinator.acquire("liveStart"), { code: "PROBE_BUSY" });
                    opts.onProgress?.({ state: "JOINING", ipv4: "0.0.0.0", port: 4441 });
                    opts.onProgress?.({ state: "READY", ipv4: "192.168.1.50", port: 4441 });
                    assert.strictEqual(params.ssid, "MyLab-2.4G");
                    assert.ok(!("clientIpv4" in params));
                    return {
                        boardMode: "WIFI",
                        state: "READY",
                        ipv4: "192.168.1.50",
                        port: 4441,
                        host: "192.168.1.50:4441",
                        localMac: "E2826BF1714E"
                    };
                }
            }
        });

        await assert.rejects(actions._applySymmetricBind("COM17", serialBoards[0], serialBoards, "E2826BF1714E"), {
            code: "PROBE_CONFIGURATION_CHANGED"
        });
        assert.deepStrictEqual(peerCalls, []);
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection"), undefined);
        fixture.settings.delete("nearDap.peer");
        const initialSettings = new Map(fixture.settings);
        // 1. Scan & Symmetric Mutual Bind (COM17 <-> COM18) — zero persist/role prompts!
        quickPickQueue.push(
            (items) => items.find((i) => i.value === "COM17"),
            (items) => items.find((i) => i.value === "scan"),
            (items) => items.find((i) => i.mac === "E2826BF1714E")
        );
        assert.strictEqual(await actions.managePairing(), true);
        assert.deepEqual(
            readbacks.map((b) => b.pinnedMac),
            ["E2826BF1714E", "E2BB006329A6"]
        );
        assert.deepStrictEqual(peerCalls, [
            { port: "COM17", peer: "E2826BF1714E", switchToSle: true },
            { port: "COM18", peer: "E2BB006329A6", switchToSle: true }
        ]);
        assert.deepStrictEqual(fixture.settings, initialSettings);
        assert.strictEqual(fixture.state.get("mcu.backend"), "near-dap");
        assert.deepStrictEqual(fixture.state.get("mcu.nearDapSelection"), {
            peer: "",
            serialMac: "E2BB006329A6",
            peerSave: false,
            port: "COM17",
            mode: "sle"
        });
        assert.equal(coordinator.anyActive(), false);

        // 2. Streamlined 2-step Wi-Fi provisioning (no persist prompt)
        quickPickQueue.push(
            (items) => items.find((i) => i.value === "COM18"),
            (items) => items.find((i) => i.rescan),
            (items) => items.find((i) => i.ssid === "MyLab-2.4G")
        );
        inputQueue.push("supersecretpass");
        assert.strictEqual(await actions.configureWifi(), true);
        assert.deepStrictEqual(fixture.settings, initialSettings);
        assert.strictEqual(fixture.state.get("mcu.backend"), "near-dap");
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").mode, "wifi");
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").wifiHost, "192.168.1.50:4441");
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").port, "COM17");

        // 3. Wi-Fi manual IP, saved Wi-Fi 1-click return, and card-scoped Wired switch via configureConnection
        quickPickQueue.push(
            (items) => items.find((i) => i.kind === "wifi"),
            (items) => items.find((i) => i.kind === "manualWifi")
        );
        inputQueue.push("192.168.1.88:4441");
        assert.strictEqual(await actions.configureConnection(), true);
        assert.deepStrictEqual(fixture.settings, initialSettings);
        assert.strictEqual(fixture.state.get("mcu.backend"), "near-dap");
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").mode, "wifi");
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").wifiHost, "192.168.1.88:4441");

        // Card quick-config on COM18 switches straight to USB Wired without re-asking for port
        quickPickQueue.push((items) => items.find((i) => i.kind === "wired"));
        assert.strictEqual(
            await actions.configureConnection({ deviceId: "near-dap:COM18", port: "COM18", transportKind: "serial" }),
            true
        );
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").mode, "wired");
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").port, "COM18");

        // Returning to Wi-Fi offers 1-click saved address
        quickPickQueue.push(
            (items) => items.find((i) => i.kind === "wifi"),
            (items) => items.find((i) => i.kind === "savedWifi")
        );
        assert.strictEqual(await actions.configureConnection(), true);
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").mode, "wifi");
        assert.strictEqual(fixture.state.get("mcu.nearDapSelection").wifiHost, "192.168.1.88:4441");
        assert.deepStrictEqual(fixture.settings, initialSettings);

        // Card quick-config on COM18 -> Pair skips board picker and operates directly on COM18
        peerCalls.length = 0;
        quickPickQueue.push(
            (items) => items.find((i) => i.kind === "pair"),
            (items) => items.find((i) => i.value === "clear")
        );
        assert.strictEqual(
            await actions.configureConnection({ deviceId: "near-dap:COM18", port: "COM18", transportKind: "serial" }),
            true
        );
        assert.deepStrictEqual(peerCalls, [{ port: "COM18", peer: "ANY", switchToSle: false }]);

        assert.ok(infos.length >= 3);
        fixture.dispose();
    });

    await scenario(
        "v0.2+ control supports active AT+E5SCAN=<ms>, +E5WIFIINFO fast-fail, ,SAVE persistence, identify/reboot, and LAN discovery actions",
        async () => {
            // 1. Active AT+E5SCAN=600 discovers symmetric peers + reads atomic AT+E5STAT?
            const v2Board = new FakeSerialBoard({
                binaryMode: false,
                mode: "SLE",
                supportActiveScan: true,
                supportV2At: true,
                scanEntries: [{ mac: "E2826BF1714E", rssi: -45, pinnedTo: "", ageMs: 30 }],
                wifiInfoLine: "+E5WIFIINFO:NONE,-49,6,192.168.1.100,0,0,1"
            });
            const clock = createFastClock();
            const v2PortFactory = async (_port, _baud, opts) => v2Board.createPort(opts);
            const scanRes = await scanNearDapTargets("COM17", {
                portFactory: v2PortFactory,
                clock,
                scanWindowMs: 600
            });
            assert.strictEqual(scanRes.active, true);
            assert.strictEqual(scanRes.targets[0].mac, "E2826BF1714E");
            assert.strictEqual(scanRes.board.fwVersion, "0.4.0");
            assert.strictEqual(scanRes.board.gitSha, "1b1e152");
            assert.strictEqual(scanRes.board.sleRssi, -29);
            assert.ok(v2Board.seenAtCmds.includes("AT+E5SCAN=600"));

            // 2. Always-persisted Wi-Fi config returns +E5WIFIINFO rssi/channel/saved without client IPv4
            const savedWifi = await configureNearDapWifi(
                "COM17",
                { ssid: "Lab-2.4G", password: "secret-password" },
                { portFactory: v2PortFactory, clock, pollIntervalMs: 5 }
            );
            assert.ok(!v2Board.lastWifiCommand.includes("192.168."));
            assert.strictEqual(savedWifi.rssi, -49);
            assert.strictEqual(savedWifi.channel, 6);
            assert.strictEqual(savedWifi.saved, true);

            // 3. +E5WIFIINFO:AUTH_FAIL fast-fails immediately instead of waiting for timeout
            const badAuthBoard = new FakeSerialBoard({
                binaryMode: false,
                wifiStates: [{ state: "RETRY", ipv4: "0.0.0.0", port: 4441 }],
                wifiInfoLine: "+E5WIFIINFO:AUTH_FAIL,0,0,192.168.1.100,0,0,0"
            });
            await assert.rejects(
                configureNearDapWifi(
                    "COM17",
                    { ssid: "Lab-2.4G", password: "wrong-password" },
                    {
                        portFactory: async (_port, _baud, opts) => badAuthBoard.createPort(opts),
                        clock,
                        timeoutMs: 25000,
                        pollIntervalMs: 5
                    }
                ),
                { code: "NEARDAP_WIFI_AUTH_FAIL", i18nKey: "neardap.wifiReasonAuthFail" }
            );
            assert.ok(badAuthBoard.seenAtCmds.includes("AT+E5WIFI"), "cancels Wi-Fi cleanly after fast-fail");

            // 4. Identify & Reboot work in both binary mode and AT mode, and reject mismatched board MAC
            const binBoard = new FakeSerialBoard({ binaryMode: true, localMac: "E2BB006329A6" });
            const binPortFactory = async (_port, _baud, opts) => binBoard.createPort(opts);
            const idBin = await identifyNearDapBoard("COM17", {
                portFactory: binPortFactory,
                clock,
                durationMs: 2000,
                expectedLocalMac: "E2BB006329A6"
            });
            assert.strictEqual(idBin.via, "binary");
            assert.ok(binBoard.seenBinCmds.some((c) => c.msgType === BIN_CMD_IDENTIFY));
            await assert.rejects(
                identifyNearDapBoard("COM17", {
                    portFactory: binPortFactory,
                    clock,
                    expectedLocalMac: "AABBCCDDEEFF"
                }),
                { code: "NEARDAP_BOARD_CHANGED" }
            );
            const rbBin = await rebootNearDapBoard("COM17", {
                portFactory: binPortFactory,
                clock,
                expectedLocalMac: "E2BB006329A6"
            });
            assert.strictEqual(rbBin.via, "binary");
            assert.ok(binBoard.seenBinCmds.some((c) => c.msgType === BIN_CMD_REBOOT));

            const idAt = await identifyNearDapBoard("COM17", {
                portFactory: v2PortFactory,
                clock,
                durationMs: 1500
            });
            assert.strictEqual(idAt.via, "at");
            assert.ok(v2Board.seenAtCmds.includes("AT+E5ID=1500"));
            const rbAt = await rebootNearDapBoard("COM17", { portFactory: v2PortFactory, clock });
            assert.strictEqual(rbAt.via, "at");
            assert.ok(v2Board.seenAtCmds.includes("AT+RST"));

            // 5. NearDapActions: discoverWifiBoards, identifyBoard, rebootBoard, and Wi-Fi ,SAVE flow
            const fixture = createFixture();
            const infos = [];
            const quickPickQueue = [];
            const inputQueue = [];
            const recordedTelemetry = [];
            let persistPassed = null;
            let identifiedPort = "";
            let rebootedPort = "";
            fixture.vscode.window = {
                showQuickPick: async (items) => {
                    const selector = quickPickQueue.shift();
                    return typeof selector === "function" ? selector(items) : items[0];
                },
                showInputBox: async () => inputQueue.shift(),
                withProgress: async (_opts, task) =>
                    task({ report() {} }, { isCancellationRequested: false, onCancellationRequested() {} }),
                showInformationMessage: (msg) => infos.push(msg),
                showWarningMessage: (msg) => infos.push(msg)
            };
            const coordinator = new ProbeCoordinator();
            const actions = new NearDapActions(
                {
                    _t: (k) => k,
                    _assertConnectionEditable() {},
                    _probeCoordinator: coordinator,
                    _connectedProbes: {
                        refresh: async () => {}
                    },
                    _context: fixture.context,
                    connectionConfigurationChanged() {},
                    updateView: async () => {}
                },
                {
                    vscode: fixture.vscode,
                    scanSerialBoards: async () => [
                        formatNearDapDevice({ port: "COM17", localMac: "E2BB006329A6", linkState: "READY" })
                    ],
                    recordWifiTelemetry: (entry) => recordedTelemetry.push(entry),
                    control: {
                        scanWifiNetworks: async () => [],
                        discoverNearDapWifiProbes: async () => [
                            {
                                mac: "E2826BF1714E",
                                host: "192.168.1.77",
                                port: 4441,
                                rssi: -51,
                                channel: 6,
                                busy: false,
                                state: "READY",
                                endpoint: "192.168.1.77:4441",
                                address: "192.168.1.77"
                            }
                        ],
                        configureNearDapWifi: async (_port, params) => {
                            persistPassed = params.password;
                            return {
                                boardMode: "WIFI",
                                state: "READY",
                                ipv4: "192.168.1.80",
                                port: 4441,
                                host: "192.168.1.80:4441",
                                localMac: "E2BB006329A6",
                                rssi: -54,
                                channel: 6,
                                saved: true
                            };
                        },
                        identifyNearDapBoard: async (port) => {
                            identifiedPort = port;
                            return { ok: true, port };
                        },
                        rebootNearDapBoard: async (port) => {
                            rebootedPort = port;
                            return { ok: true, port };
                        }
                    }
                }
            );

            // LAN Wi-Fi discovery selects 192.168.1.77:4441 and caches RSSI telemetry
            quickPickQueue.push(
                (items) => items.find((i) => i.kind === "wifi"),
                (items) => items.find((i) => i.kind === "discoverWifi"),
                (items) => items.find((i) => i.probe?.host === "192.168.1.77")
            );
            assert.strictEqual(await actions.configureConnection(), true);
            assert.strictEqual(fixture.settings.get("nearDap.mode"), undefined);
            assert.strictEqual(fixture.settings.get("nearDap.wifiHost"), undefined);
            assert.strictEqual(fixture.state.get("mcu.nearDapSelection").mode, "wifi");
            assert.strictEqual(fixture.state.get("mcu.nearDapSelection").wifiHost, "192.168.1.77:4441");
            assert.strictEqual(recordedTelemetry[0].rssi, -51);

            // Wi-Fi provisioning works in 2 inputs with Open AP (empty password) and zero persist prompt!
            inputQueue.push("OpenLab-2.4G", "");
            assert.strictEqual(await actions.configureWifi(), true);
            assert.strictEqual(persistPassed, "");

            // Identify and Reboot actions from configureConnection menu
            quickPickQueue.push((items) => items.find((i) => i.kind === "identify"));
            assert.strictEqual(await actions.configureConnection({ port: "COM17", transportKind: "serial" }), true);
            assert.strictEqual(identifiedPort, "COM17");

            quickPickQueue.push((items) => items.find((i) => i.kind === "reboot"));
            assert.strictEqual(await actions.configureConnection({ port: "COM17", transportKind: "serial" }), true);
            assert.strictEqual(rebootedPort, "COM17");
            assert.strictEqual(coordinator.anyActive(), false);
            fixture.dispose();
        }
    );

    await scenario(
        "NearDapWifiTransport handles inline mem ops, TransferAbort without reply, timeout disconnect, and subcommand mismatch",
        async () => {
            let memWord = 0x11223344;
            let abortReceived = 0;
            let mode = "normal"; // "normal" | "hang" | "wrong-subcmd"
            const server = net.createServer((socket) => {
                socket.setNoDelay(true);
                const parser = new TcpDapFrameParser();
                socket.on("data", (chunk) => {
                    parser.push(chunk);
                    let frame;
                    while ((frame = parser.popFrame()) !== null) {
                        if (frame.type === TCP_REQ_TYPE) {
                            const cmd = frame.payload[0];
                            if (cmd === 0x07) {
                                abortReceived++;
                                continue; // Firmware emits no reply for DAP_TransferAbort.
                            }
                            if (mode === "hang") continue;
                            if (cmd === 0x00 && frame.payload[1] === 0xff) {
                                const rsp = Buffer.alloc(4);
                                rsp[0] = 0x00;
                                rsp[1] = 2;
                                rsp.writeUInt16LE(512, 2);
                                socket.write(encodeTcpDapPacket(rsp, TCP_RSP_TYPE));
                            } else if (cmd === 0x00 && frame.payload[1] === 0xf0) {
                                socket.write(encodeTcpDapPacket(Buffer.from([0x00, 1, 0x31]), TCP_RSP_TYPE));
                            } else {
                                socket.write(encodeTcpDapPacket(Buffer.from([cmd, 0x00]), TCP_RSP_TYPE));
                            }
                        } else if (frame.type === TCP_STATUS_REQ_TYPE) {
                            const st = buildStatusBuf({
                                packetSize: 512,
                                localMac: "E2826BF1714E",
                                peerMac: "000000000000",
                                wifiState: 3,
                                wifiRssi: -45
                            });
                            socket.write(encodeTcpDapPacket(st, TCP_STATUS_RSP_TYPE));
                        } else if (frame.type === TCP_STREAM_CTRL_REQ_TYPE) {
                            const sub = frame.payload[0];
                            if (mode === "wrong-subcmd") {
                                socket.write(
                                    encodeTcpDapPacket(
                                        Buffer.alloc(STREAM_STATS_RSP_SIZE, 0x99),
                                        TCP_STREAM_CTRL_RSP_TYPE
                                    )
                                );
                                continue;
                            }
                            if (sub === STREAM_SUBCMD_MEM_OP) {
                                const op = frame.payload[1];
                                const size = frame.payload[2];
                                const addr = frame.payload.readUInt32LE(4);
                                const val = frame.payload.readUInt32LE(8);
                                const rsp = Buffer.alloc(STREAM_MEM_OP_RSP_SIZE);
                                rsp[0] = STREAM_SUBCMD_MEM_OP;
                                rsp[2] = size;
                                rsp.writeUInt32LE(addr >>> 0, 4);
                                if (addr === 0xdead0000) {
                                    rsp[1] = STREAM_STATUS_SWD_FAIL;
                                    rsp[3] = 4;
                                } else if (op === STREAM_MEM_OP_WRITE) {
                                    memWord = val >>> 0;
                                    rsp[1] = STREAM_STATUS_OK;
                                    rsp[3] = 1;
                                    rsp.writeUInt32LE(memWord, 8);
                                } else {
                                    rsp[1] = STREAM_STATUS_OK;
                                    rsp[3] = 1;
                                    rsp.writeUInt32LE(memWord, 8);
                                }
                                socket.write(encodeTcpDapPacket(rsp, TCP_STREAM_CTRL_RSP_TYPE));
                            } else if (sub === STREAM_SUBCMD_STATS || sub === STREAM_SUBCMD_STOP) {
                                const rsp = Buffer.alloc(STREAM_STATS_RSP_SIZE);
                                rsp[0] = sub;
                                rsp[1] = STREAM_STATUS_OK;
                                socket.write(encodeTcpDapPacket(rsp, TCP_STREAM_CTRL_RSP_TYPE));
                            }
                        }
                    }
                });
            });
            await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
            const { port } = /** @type {net.AddressInfo} */ (server.address());
            try {
                // 1. Inline mem read/write + DAP_TransferAbort without waiting for reply
                const t1 = new NearDapWifiTransport({ host: "127.0.0.1", port, ioTimeoutMs: 250 });
                await t1.open();
                const rd = await t1.streamMemRead(0x20000000, { size: 4 });
                assert.strictEqual(rd.value, 0x11223344);
                await t1.streamMemWrite(0x20000000, Buffer.from([0x78, 0x56, 0x34, 0x12]));
                const rd2 = await t1.streamMemRead(0x20000000, { size: 4 });
                assert.strictEqual(rd2.value, 0x12345678);
                await assert.rejects(t1.streamMemRead(0xdead0000, { size: 4 }), { code: "NEARDAP_TARGET" });
                const abortRsp = await t1.dapExchange(Buffer.from([0x07]));
                assert.deepStrictEqual(abortRsp, Buffer.from([0x07]));
                await waitFor(() => abortReceived === 1, "expected DAP_TransferAbort");
                assert.strictEqual(abortReceived, 1);
                await t1.close();

                // 2. Timeout retires the TCP connection and prevents request/response desync
                const fatalErrors = [];
                const t2 = new NearDapWifiTransport({
                    host: "127.0.0.1",
                    port,
                    ioTimeoutMs: 60,
                    onFatalError: (err) => fatalErrors.push(err)
                });
                await t2.open();
                mode = "hang";
                await assert.rejects(t2.dapExchange(Buffer.from([0x02, 0x01])), { code: "NEARDAP_TIMEOUT" });
                assert.strictEqual(t2.isOpen, false, "timed-out Wi-Fi TCP connection must be retired");
                assert.strictEqual(fatalErrors.length, 1);
                await assert.rejects(t2.dapExchange(Buffer.from([0x02, 0x01])), { code: "NEARDAP_CLOSED" });

                // 3. Wrong stream control subcommand retires the TCP connection
                mode = "normal";
                const subcmdFatals = [];
                const t3 = new NearDapWifiTransport({
                    host: "127.0.0.1",
                    port,
                    ioTimeoutMs: 200,
                    onFatalError: (err) => subcmdFatals.push(err)
                });
                await t3.open();
                mode = "wrong-subcmd";
                await assert.rejects(t3.streamTargetStats(), { code: "NEARDAP_PROTOCOL" });
                assert.strictEqual(t3.isOpen, false);
                assert.strictEqual(subcmdFatals.length, 1);
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
        }
    );

    await scenario("withNearDapAtSession retries EXIT_BIN when board replies BIN_STATUS_BUSY", async () => {
        const board = new FakeSerialBoard({ binaryMode: true });
        const clock = createFastClock();
        let exitAttempts = 0;
        const origCreatePort = board.createPort.bind(board);
        const portFactory = (_port, _baud, opts) => {
            const p = origCreatePort(opts);
            const origWrite = p.write.bind(p);
            p.write = async (data) => {
                if (board.binaryMode && data[0] === 0xa5 && data[2] === BIN_CMD_EXIT_BIN) {
                    exitAttempts++;
                    if (exitAttempts === 1) {
                        const seq = data.readUInt16LE(4);
                        board.enqueueRx(encodeBinFrame(BIN_CMD_EXIT_BIN, seq, Buffer.alloc(0), BIN_STATUS_BUSY));
                        return;
                    }
                }
                return origWrite(data);
            };
            return p;
        };
        const info = await readNearDapBoardInfo("COM17", { portFactory, clock });
        assert.strictEqual(exitAttempts, 2, "retried EXIT_BIN after BIN_STATUS_BUSY");
        assert.strictEqual(info.localMac, "E2BB006329A6");
    });

    await scenario(
        "withNearDapAtSession waits for Linux post-reset AT readiness and scanNearDapTargets uses 2000ms active window",
        async () => {
            const board = new FakeSerialBoard({
                binaryMode: false,
                supportActiveScan: true,
                supportV2At: true,
                scanEntries: [{ mac: "E2826BF1714E", rssi: -84, pinnedTo: "", ageMs: 120 }]
            });
            const clock = createFastClock();
            let bootDropped = false;
            const origCreatePort = board.createPort.bind(board);
            const portFactory = (_port, _baud, opts) => {
                const p = origCreatePort(opts);
                const origWrite = p.write.bind(p);
                p.write = async (data) => {
                    const text = Buffer.from(data).toString("ascii");
                    if (!bootDropped && text.includes("AT+E5STAT?")) {
                        bootDropped = true;
                        board.enqueueRx(Buffer.from("boot.\r\nAPP|dbg uart init ok.\r\n", "ascii"));
                        return;
                    }
                    return origWrite(data);
                };
                return p;
            };

            const res = await scanNearDapTargets("/dev/ttyUSB0", { portFactory, clock });
            assert.strictEqual(bootDropped, true, "simulated initial ROM boot drop on Linux tty open");
            assert.strictEqual(res.active, true);
            assert.strictEqual(res.targets.length, 1);
            assert.strictEqual(res.targets[0].mac, "E2826BF1714E");
            assert.strictEqual(res.targets[0].rssi, -84);
            assert.ok(board.seenAtCmds.includes("AT+E5SCAN=2000"), "uses 2000 ms default active scan window");
        }
    );

    await scenario(
        "NearDapActions configuration dropdowns use concise single-line items with aligned labels in zh and en",
        async () => {
            const { t } = require("../src/i18n");
            const fixture = createFixture();
            fixture.settings.set("nearDap.wifiHost", "192.168.1.50:4441");
            const captured = [];
            let lang = "zh";
            let pickNext = () => null;
            fixture.vscode.QuickPickItemKind = { Separator: -1 };
            fixture.vscode.window = {
                showQuickPick: async (items) => {
                    captured.push(items);
                    return pickNext(items);
                }
            };
            const actions = new NearDapActions(
                {
                    _t: (key, params) => t(lang, key, params),
                    _assertConnectionEditable() {},
                    _probeCoordinator: new ProbeCoordinator(),
                    _connectedProbes: { refresh: async () => {} },
                    _context: fixture.context,
                    connectionConfigurationChanged() {},
                    updateView: async () => {}
                },
                {
                    vscode: fixture.vscode,
                    scanSerialBoards: async () => []
                }
            );
            try {
                for (const locale of ["zh", "en"]) {
                    lang = locale;
                    captured.length = 0;
                    pickNext = (items) => (captured.length === 1 ? items.find((i) => i.kind === "wifi") : null);
                    assert.strictEqual(await actions.configureConnection(), null);
                    assert.strictEqual(captured.length, 2);
                    const mainOptions = captured[0].filter((item) => item.kind !== -1);
                    assert.strictEqual(mainOptions.length, 6);
                    assert.ok(
                        mainOptions.every((item) => /^\$\([a-z0-9-]+\)\s/.test(item.label)),
                        `${locale} main menu items must include a codicon prefix`
                    );
                    assert.ok(mainOptions.find((i) => i.kind === "wifi")?.label.startsWith("$(rss) "));
                    assert.strictEqual(
                        mainOptions.find((i) => i.kind === "stopWifi"),
                        undefined
                    );
                    assert.ok(
                        mainOptions.every((item) => item.detail === undefined && item.description),
                        `${locale} main menu items must stay single-line with concise descriptions`
                    );
                    const stripIcon = (label) => label.replace(/^\$\([^)]+\)\s*/, "");
                    const mainLengths = mainOptions.map((item) => stripIcon(item.label).length);
                    assert.ok(
                        Math.max(...mainLengths) - Math.min(...mainLengths) <= 5,
                        `${locale} main menu labels should stay tightly aligned: ${mainOptions.map((i) => i.label).join(", ")}`
                    );
                    const wifiOptions = captured[1];
                    assert.strictEqual(wifiOptions.length, 4);
                    assert.ok(
                        wifiOptions[0].description.includes("192.168.1.50"),
                        `${locale} saved address keeps IP in description for aligned labels`
                    );
                    const wifiLengths = wifiOptions.map((item) => stripIcon(item.label).length);
                    assert.ok(
                        Math.max(...wifiLengths) - Math.min(...wifiLengths) <= 3,
                        `${locale} Wi-Fi menu labels should stay tightly aligned: ${wifiOptions.map((i) => i.label).join(", ")}`
                    );
                }
            } finally {
                fixture.dispose();
            }
        }
    );

    console.log("Near-DAP SLE explicit pairing and Wi-Fi tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
