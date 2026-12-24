"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { render } = require("./helpers/render-webview");
const { loadProvider } = require("./helpers/load-provider");
const { createFixture } = require("./helpers/service-fixture");
const { getModernWebviewContent } = require("../src/modernView");
const { createSidebarHandler } = require("../src/controllers/sidebarRoutes");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { HOST_CONFIRMATION_KEYS } = require("../src/workspaceSettings");
const { ConfigurationStore } = require("../src/services/configurationStore");
const { CACHE_KEYS } = require("../src/cacheKeys");
const { listSerialAttachments } = require("../src/hardware/serialDiscovery");
const { ProbeInventoryService } = require("../src/services/probeInventoryService");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { SamplingConfiguration, detectScriptWorkspace } = require("../src/services/samplingConfiguration");
const { createNearDapBackend } = require("../src/backends/nearDap");
const { BackendRegistry } = require("../src/backends/registry");
const { BackendRouter } = require("../src/backends/router");
const {
    BIN_CMD_PING,
    BIN_MODE_SLE,
    BIN_PROTO_VERSION,
    BIN_STATUS_OK,
    BIN_STATUS_PAYLOAD_SIZE,
    encodeBinFrame,
    parseAtStatLine
} = require("../src/nearDapProtocol");
const {
    NearDapDiscovery,
    scanWifiNetworks,
    isNearDapSerialCandidate,
    extractComPort,
    listWindowsSerialCandidates,
    listLinuxSerialCandidates,
    probeNearDapPort,
    formatNearDapDevice,
    discoverNearDapWifiProbes,
    createPassiveWifiAnnounceListener
} = require("../src/nearDapDiscovery");

function makeBinStatusPayload({ localMac = "E2BB006329A6", peerMac = "E2826BF1714E", boardMode = BIN_MODE_SLE } = {}) {
    const payload = Buffer.alloc(BIN_STATUS_PAYLOAD_SIZE);
    payload[0] = BIN_PROTO_VERSION; // protoVer v4
    payload[1] = 0x01 | 0x02 | 0x04 | 0x40 | 0x80; // sleEnabled|connected|linkReady|pipelined|streamSupported
    payload.writeUInt16LE(1024, 2);
    payload.writeUInt32LE(2000000, 4);
    payload[8] = boardMode;
    payload[9] = 1; // INITIATOR
    payload[10] = 5; // READY
    payload[11] = 2; // 4M
    payload[12] = 10; // MCS10
    payload.writeUInt16LE(32, 13); // 4.00 ms
    payload.writeUInt16LE(1500, 15);
    Buffer.from(localMac, "hex").copy(payload, 17);
    Buffer.from(peerMac, "hex").copy(payload, 23);
    payload[35] = 0;
    payload[36] = 4;
    payload[37] = 0;
    payload[38] = 48;
    payload[53] = 1;
    return payload;
}

function makeFakeSerialPort({
    mode = "at",
    statLine = "+E5STAT:SLE,E2BB006329A6,0.4.0,1b1e152,READY,E2826BF1714E,ANY,-40,OFF,0.0.0.0,0,0,NONE,FFFF,NONE"
} = {}) {
    let baud = 2000000;
    let rxQueue = [];
    let closed = false;
    return {
        writes: [],
        get closed() {
            return closed;
        },
        flushInput() {
            rxQueue = [];
        },
        async setBaudrate(next) {
            baud = next;
        },
        async write(data) {
            const buf = Buffer.from(data);
            this.writes.push({ baud, data: buf });
            if (mode === "binary" && baud === 2000000 && buf[0] === 0xa5 && buf[2] === BIN_CMD_PING) {
                rxQueue.push(encodeBinFrame(BIN_CMD_PING, 1, makeBinStatusPayload(), BIN_STATUS_OK));
            } else if (mode === "at" && baud === 115200 && buf.toString("ascii").includes("AT+E5STAT?")) {
                rxQueue.push(Buffer.from(`${statLine}\r\nOK\r\n`, "ascii"));
            }
        },
        async readSome() {
            if (rxQueue.length) return rxQueue.shift();
            await new Promise((r) => setTimeout(r, 2));
            return Buffer.alloc(0);
        },
        async readLine(timeoutMs) {
            const deadline = Date.now() + timeoutMs;
            let text = "";
            while (Date.now() < deadline) {
                const chunk = await this.readSome();
                if (chunk.length) {
                    text += chunk.toString("ascii");
                    const nl = text.indexOf("\n");
                    if (nl >= 0) return text.slice(0, nl).trim();
                }
            }
            return null;
        },
        async close() {
            closed = true;
        }
    };
}

function createFakeWinCfgMgr(devices) {
    const idsText = devices.map((d) => d.id).join("\0") + "\0\0";
    const byId = new Map(devices.map((d, i) => [d.id, { ...d, node: i + 1 }]));
    const byNode = new Map(devices.map((d, i) => [i + 1, d]));
    return {
        listSize(num) {
            num.writeUInt32LE(idsText.length, 0);
            return 0;
        },
        list(_filter, buf) {
            Buffer.from(idsText, "utf16le").copy(buf);
            return 0;
        },
        locate(num, id) {
            const entry = byId.get(id);
            if (!entry) return 1;
            num.writeUInt32LE(entry.node, 0);
            return 0;
        },
        property(node, propKey, type, buf, size) {
            const dev = byNode.get(node);
            if (!dev) return 1;
            const pid = propKey.readUInt32LE(16);
            if (pid === 14) {
                const encoded = Buffer.from((dev.name || "") + "\0", "utf16le");
                encoded.copy(buf);
                type.writeUInt32LE(0x12, 0);
                size.writeUInt32LE(encoded.length, 0);
                return 0;
            }
            if (pid === 102 && dev.arrival) {
                buf.writeBigUInt64LE(BigInt(dev.arrival), 0);
                type.writeUInt32LE(0x10, 0);
                size.writeUInt32LE(8, 0);
                return 0;
            }
            return 1;
        }
    };
}

async function main() {
    await scenario("Wi-Fi picker filters by band, preserves SSIDs and ranks unique networks", async () => {
        const result = await scanWifiNetworks({
            platform: "linux",
            run: async (file, args) => {
                assert.strictEqual(file, "nmcli");
                assert.ok(args.includes("--rescan"));
                return [
                    " :2412 MHz:44:实验室:2.4G",
                    " :2437 MHz:98:实验室:2.4G",
                    "*:2462 MHz:20:Current",
                    ":2412 MHz:65:Other",
                    " :5180 MHz:99:Other",
                    " :5785 MHz:100:5G",
                    " :2412 MHz:60:",
                    " :2412 MHz:40:" + "中".repeat(11)
                ].join("\n");
            }
        });
        assert.deepStrictEqual(result, [
            { ssid: "Current", signal: 20, connected: true },
            { ssid: "实验室:2.4G", signal: 98, connected: false },
            { ssid: "Other", signal: 65, connected: false }
        ]);
        const windows = await scanWifiNetworks({
            platform: "win32",
            run: async () =>
                "SSID 1 : Office\r\n    BSSID 1 : aa\r\n       Signal : 80%\r\n       Channel : 6\r\n" +
                "SSID 2 : Other\r\n    BSSID 1 : bb\r\n       信号 : 90%\r\n       频段 : 6 GHz\r\n       频道 : 5\r\n"
        });
        assert.deepStrictEqual(windows, [{ ssid: "Office", signal: 80, connected: false }]);
        assert.deepStrictEqual(
            await scanWifiNetworks({
                platform: "linux",
                run: async () => {
                    throw new Error("unavailable");
                }
            }),
            []
        );
    });

    await scenario(
        "Windows wlanapi scanner handles UTF-8 SSIDs, band filtering, retries, cleanup and fallback",
        async () => {
            const makeInterfaceList = (items) => {
                const buf = Buffer.alloc(8 + items.length * 532);
                buf.writeUInt32LE(items.length, 0);
                items.forEach((item, index) => {
                    const base = 8 + index * 532;
                    item.guid.copy(buf, base);
                    buf.writeInt32LE(item.state, base + 528);
                });
                return buf;
            };
            const makeConnectionAttrs = (ssid, state = 1) => {
                const buf = Buffer.alloc(556);
                buf.writeUInt32LE(state, 0);
                const raw = Buffer.from(ssid, "utf8");
                buf.writeUInt32LE(raw.length, 520);
                raw.copy(buf, 524);
                return buf;
            };
            const makeBssList = (entries) => {
                const totalSize = 8 + entries.length * 360;
                const buf = Buffer.alloc(totalSize);
                buf.writeUInt32LE(totalSize, 0);
                buf.writeUInt32LE(entries.length, 4);
                entries.forEach((entry, index) => {
                    const base = 8 + index * 360;
                    const raw = Buffer.isBuffer(entry.ssid) ? entry.ssid : Buffer.from(entry.ssid, "utf8");
                    buf.writeUInt32LE(entry.length ?? raw.length, base);
                    raw.subarray(0, 32).copy(buf, base + 4);
                    buf.writeUInt32LE(entry.quality, base + 60);
                    buf.writeUInt32LE(entry.freqKhz, base + 92);
                });
                return buf;
            };

            const createFakeWlanApi = ({
                interfaces = [],
                bssSequence = [],
                connected = "",
                openStatus = 0,
                enumStatus = 0,
                scanStatus = 0,
                bssStatus = 0,
                queryStatus = 0
            } = {}) => {
                const allocations = new Map();
                const freed = [];
                let nextPtr = 1;
                let closed = 0;
                let scanned = 0;
                let bssReads = 0;
                const alloc = (buf) => {
                    const ptr = nextPtr++;
                    allocations.set(ptr, buf);
                    return ptr;
                };
                return {
                    get freedCount() {
                        return freed.length;
                    },
                    get outstanding() {
                        return allocations.size;
                    },
                    get closed() {
                        return closed;
                    },
                    get scanned() {
                        return scanned;
                    },
                    openHandle(_ver, _res, negotiated, out) {
                        if (openStatus !== 0) return openStatus;
                        negotiated.writeUInt32LE(2, 0);
                        out[0] = 99;
                        return 0;
                    },
                    closeHandle(handle) {
                        assert.strictEqual(handle, 99);
                        closed++;
                        return 0;
                    },
                    enumInterfaces(_handle, _res, out) {
                        if (enumStatus !== 0) return enumStatus;
                        out[0] = alloc(makeInterfaceList(interfaces));
                        return 0;
                    },
                    scan() {
                        scanned++;
                        return scanStatus;
                    },
                    queryInterface(_handle, _guid, opcode, _res, sizeBuf, out) {
                        assert.strictEqual(opcode, 7);
                        if (queryStatus !== 0) return queryStatus;
                        const buf = makeConnectionAttrs(connected, connected ? 1 : 4);
                        sizeBuf.writeUInt32LE(buf.length, 0);
                        out[0] = alloc(buf);
                        return 0;
                    },
                    getNetworkBssList(_handle, _guid, _ssid, bssType, security, _res, out) {
                        assert.strictEqual(bssType, 3);
                        assert.strictEqual(security, 0);
                        if (bssStatus !== 0) return bssStatus;
                        const buf = bssSequence[Math.min(bssReads, bssSequence.length - 1)] || makeBssList([]);
                        bssReads++;
                        out[0] = alloc(buf);
                        return 0;
                    },
                    freeMemory(ptr) {
                        freed.push(ptr);
                        allocations.delete(ptr);
                    },
                    readBytes(ptr, length) {
                        return allocations.get(ptr).subarray(0, length);
                    }
                };
            };

            const guidA = Buffer.alloc(16, 0x11);
            const guidB = Buffer.alloc(16, 0x22);
            const clock = new FakeClock();
            const api = createFakeWlanApi({
                interfaces: [
                    { guid: guidA, state: 4 },
                    { guid: guidB, state: 1 }
                ],
                connected: "当前WiFi:2.4G",
                bssSequence: [
                    makeBssList([]),
                    makeBssList([]),
                    makeBssList([
                        { ssid: "实验室", quality: 45, freqKhz: 2412000 },
                        { ssid: "实验室", quality: 88, freqKhz: 2462000 },
                        { ssid: "当前WiFi:2.4G", quality: 52, freqKhz: 2437000 },
                        { ssid: "Only5G", quality: 99, freqKhz: 5180000 },
                        { ssid: "Only6G", quality: 99, freqKhz: 5955000 },
                        { ssid: "", quality: 70, freqKhz: 2412000 },
                        { ssid: Buffer.from([0xff, 0xfe]), quality: 70, freqKhz: 2412000 },
                        { ssid: "TooLong", length: 33, quality: 70, freqKhz: 2412000 }
                    ])
                ]
            });
            const pending = scanWifiNetworks({ platform: "win32", wlanApi: api, clock, scanWaitMs: 500 });
            await clock.advance(500);
            await clock.advance(500);
            const networks = await pending;
            assert.deepStrictEqual(networks, [
                { ssid: "当前WiFi:2.4G", signal: 52, connected: true },
                { ssid: "实验室", signal: 88, connected: false }
            ]);
            assert.strictEqual(api.scanned, 2);
            assert.strictEqual(api.closed, 1);
            assert.strictEqual(api.outstanding, 0);
            assert.ok(api.freedCount >= 4);

            const emptyApi = createFakeWlanApi({ interfaces: [] });
            assert.deepStrictEqual(
                await scanWifiNetworks({
                    platform: "win32",
                    wlanApi: emptyApi,
                    run: async () => {
                        throw new Error("should not run netsh when wlanapi reports no interfaces");
                    }
                }),
                []
            );
            assert.strictEqual(emptyApi.scanned, 0);
            assert.strictEqual(emptyApi.closed, 1);
            assert.strictEqual(emptyApi.outstanding, 0);

            const badSizeBuf = Buffer.alloc(8);
            badSizeBuf.writeUInt32LE(10, 0);
            badSizeBuf.writeUInt32LE(1, 4);
            const malformedApi = createFakeWlanApi({
                interfaces: [{ guid: guidA, state: 4 }],
                bssSequence: [badSizeBuf]
            });
            assert.deepStrictEqual(
                await scanWifiNetworks({ platform: "win32", wlanApi: malformedApi, scanWaitMs: 0 }),
                []
            );
            assert.strictEqual(malformedApi.closed, 1);
            assert.strictEqual(malformedApi.outstanding, 0);

            const reasons = [];
            const deniedApi = createFakeWlanApi({
                interfaces: [{ guid: guidA, state: 4 }],
                scanStatus: 5,
                bssStatus: 5
            });
            assert.deepStrictEqual(
                await scanWifiNetworks({
                    platform: "win32",
                    wlanApi: deniedApi,
                    scanWaitMs: 0,
                    run: async () => {
                        const err = new Error("netsh failed");
                        err.stderr = Buffer.from(
                            "Function WlanGetAvailableNetworkList returns error 5: Access is denied."
                        );
                        throw err;
                    },
                    onFailure: (reason) => reasons.push(reason)
                }),
                []
            );
            assert.deepStrictEqual(reasons, ["location_denied"]);
            assert.strictEqual(deniedApi.closed, 1);

            const recoveredReasons = [];
            const recovered = await scanWifiNetworks({
                platform: "win32",
                wlanApi: createFakeWlanApi({
                    interfaces: [{ guid: guidA, state: 4 }],
                    scanStatus: 5,
                    bssStatus: 5
                }),
                scanWaitMs: 0,
                run: async () =>
                    "SSID 1 : Fallback\r\n    BSSID 1 : aa\r\n       Signal : 72%\r\n       Channel : 11\r\n",
                onFailure: (reason) => recoveredReasons.push(reason)
            });
            assert.deepStrictEqual(recovered, [{ ssid: "Fallback", signal: 72, connected: false }]);
            assert.deepStrictEqual(recoveredReasons, []);

            // Simulate wlanapi failure and verify GBK netsh fallback output decodes cleanly.
            const gbkBytes = Buffer.concat([
                Buffer.from("SSID 1 : "),
                Buffer.from([0xd1, 0xa1, 0xcf, 0xee]), // "选项" in GBK
                Buffer.from("\n    BSSID 1 : aa\n       "),
                Buffer.from([0xd0, 0xc5, 0xba, 0xc5]), // "信号" in GBK
                Buffer.from(" : 84%\n       "),
                Buffer.from([0xb2, 0xa8, 0xb6, 0xce]), // "波段" in GBK
                Buffer.from(" : 2.4 GHz\n       "),
                Buffer.from([0xc6, 0xb5, 0xb5, 0xc0]), // "频道" in GBK
                Buffer.from(" : 6\n")
            ]);
            const fallbackGbk = await scanWifiNetworks({
                platform: "win32",
                locale: "zh-CN",
                wlanApi: {
                    openHandle() {
                        throw new Error("wlanapi failed");
                    }
                },
                run: async () => gbkBytes
            });
            assert.deepStrictEqual(fallbackGbk, [{ ssid: "选项", signal: 84, connected: false }]);

            const localized = await scanWifiNetworks({
                platform: "win32",
                run: async () =>
                    "SSID 1 : TW\n    BSSID 1 : aa\n       訊號 : 61%\n       頻道 : 1\n" +
                    "SSID 2 : JP\n    BSSID 1 : bb\n       シグナル : 55%\n       チャネル : 13\n"
            });
            assert.deepStrictEqual(localized, [
                { ssid: "TW", signal: 61, connected: false },
                { ssid: "JP", signal: 55, connected: false }
            ]);
        }
    );

    await scenario("Candidate filters match USB-UART bridges and skip Bluetooth/ACPI ports", async () => {
        assert.strictEqual(
            isNearDapSerialCandidate({ vid: "1a86", pid: "7523", name: "USB-SERIAL CH340 (COM17)" }),
            true
        );
        assert.strictEqual(isNearDapSerialCandidate({ vid: "10c4", pid: "ea60", name: "CP2102 (COM9)" }), true);
        assert.strictEqual(isNearDapSerialCandidate({ vid: "dead", pid: "beef", name: "Generic USB Hub" }), false);
        assert.strictEqual(extractComPort("USB-SERIAL CH340 (COM17)"), "COM17");
        assert.strictEqual(extractComPort("No Port Here"), "");

        const parsed = parseAtStatLine(
            "  +E5STAT:SLE,E2BB006329A6,0.4.0,1b1e152,READY,E2826BF1714E,ANY,-42,OFF,0.0.0.0,0,0,NONE,FFFF,NONE  "
        );
        assert.strictEqual(parsed.boardMode, "SLE");
        assert.strictEqual(parsed.linkState, "READY");
        assert.strictEqual(parsed.localMac, "E2BB006329A6");
        assert.strictEqual(parsed.peerMac, "E2826BF1714E");
        assert.strictEqual(parseAtStatLine("OK"), null);

        const winApi = createFakeWinCfgMgr([
            { id: "BTHENUM\\{00001101}\\1", name: "Bluetooth Serial (COM4)" },
            { id: "ACPI\\PNP0501\\0", name: "Communications Port (COM1)" },
            {
                id: "USB\\VID_1A86&PID_7523\\5&CC3F949&0&9",
                name: "USB-SERIAL CH340 (COM17)",
                arrival: "134410046668690543"
            },
            { id: "USB\\VID_0483&PID_374B\\066BFF", name: "STLink Virtual COM Port (COM8)" }
        ]);
        const winCandidates = listWindowsSerialCandidates({ api: winApi });
        assert.strictEqual(winCandidates.length, 1);
        assert.strictEqual(winCandidates[0].port, "COM17");
        assert.strictEqual(winCandidates[0].vid, "1a86");
        assert.strictEqual(winCandidates[0].pid, "7523");
        assert.strictEqual(winCandidates[0].attachmentId, "134410046668690543");
        const attachments = await listSerialAttachments({ platform: "win32", api: winApi });
        assert.ok(
            attachments.some(
                (a) => a.port === winCandidates[0].port && a.attachmentId === winCandidates[0].attachmentId
            )
        );
    });

    await scenario("Linux sysfs serial candidate scan discovers USB-UART ports", async () => {
        const files = {
            "/sys/devices/usb1/1-1/idVendor": "1a86\n",
            "/sys/devices/usb1/1-1/idProduct": "7523\n",
            "/sys/devices/usb1/1-1/product": "USB Serial\n",
            "/sys/devices/usb1/1-2/idVendor": "dead\n",
            "/sys/devices/usb1/1-2/idProduct": "beef\n",
            "/sys/devices/usb1/1-2/product": "Other Modem\n"
        };
        const options = {
            sysClassTty: "/sys/class/tty",
            readdir: async () => ["ttyS0", "ttyUSB0", "ttyACM0"],
            realpath: async (p) =>
                p.includes("ttyUSB0") ? "/sys/devices/usb1/1-1/1-1:1.0/ttyUSB0" : "/sys/devices/usb1/1-2/1-2:1.0",
            readFile: async (file) => {
                const key = file.replace(/\\/g, "/");
                if (Object.hasOwn(files, key)) return files[key];
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            }
        };
        const devnum = "/sys/devices/usb1/1-1/devnum";
        files[devnum] = "3";
        const found = await listLinuxSerialCandidates(options);
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0].port, "/dev/ttyUSB0");
        const snapshot = () => listSerialAttachments({ ...options, platform: "linux" });
        assert.equal((await snapshot())[0].attachmentId, found[0].attachmentId);
        files[devnum] = "4";
        assert.notEqual((await snapshot())[0].attachmentId, found[0].attachmentId);
        options.readdir = async () => [];
        assert.deepStrictEqual(await snapshot(), []);
        options.readdir = async () => {
            throw new Error("unavailable");
        };
        assert.equal(await snapshot(), undefined);
    });

    await scenario("probeNearDapPort handles binary fast path, AT read-only path, and silent ports", async () => {
        const binPort = makeFakeSerialPort({ mode: "binary" });
        const binRes = await probeNearDapPort("COM17", {
            binaryTimeoutMs: 40,
            atTimeoutMs: 40,
            portFactory: () => binPort
        });
        assert.strictEqual(binRes.ok, true);
        assert.strictEqual(binRes.inBinary, true);
        assert.strictEqual(binRes.localMac, "E2BB006329A6");
        assert.strictEqual(binRes.txPhy, "4M");
        assert.strictEqual(binPort.closed, true);

        const atPort = makeFakeSerialPort({ mode: "at" });
        const atRes = await probeNearDapPort("COM17", {
            binaryTimeoutMs: 15,
            atTimeoutMs: 60,
            portFactory: () => atPort
        });
        assert.strictEqual(atRes.ok, true);
        assert.strictEqual(atRes.inBinary, false);
        assert.strictEqual(atRes.linkState, "READY");
        assert.strictEqual(atRes.localMac, "E2BB006329A6");
        assert.strictEqual(atRes.peerMac, "E2826BF1714E");
        assert.strictEqual(atPort.closed, true);

        const silentPort = makeFakeSerialPort({ mode: "silent" });
        const silentRes = await probeNearDapPort("COM18", {
            binaryTimeoutMs: 10,
            atTimeoutMs: 20,
            portFactory: () => silentPort
        });
        assert.strictEqual(silentRes.ok, false);
        assert.strictEqual(silentPort.closed, true);
    });

    await scenario("NearDapDiscovery caches positive/negative probes and skips busy ports", async () => {
        let now = 1000;
        let probeCalls = [];
        let attachment = "arr-1";
        const discovery = new NearDapDiscovery({
            platform: "win32",
            now: () => now,
            listCandidates: async () => [
                {
                    port: "COM17",
                    id: "near-dap:COM17",
                    instanceId: "USB\\1",
                    vid: "1a86",
                    pid: "7523",
                    attachmentId: attachment
                },
                {
                    port: "COM18",
                    id: "near-dap:COM18",
                    instanceId: "USB\\2",
                    vid: "1a86",
                    pid: "7523",
                    attachmentId: "arr-2"
                }
            ],
            probePort: async (port) => {
                probeCalls.push(port);
                if (port === "COM17") {
                    return {
                        ok: true,
                        port: "COM17",
                        localMac: "E2BB006329A6",
                        peerMac: "E2826BF1714E",
                        linkState: "READY"
                    };
                }
                return { ok: false, port, reason: "no_response" };
            }
        });

        const first = await discovery.discover();
        assert.strictEqual(first.length, 1);
        assert.strictEqual(first[0].id, "near-dap:COM17");
        assert.deepStrictEqual(probeCalls, ["COM17", "COM18"]);

        // Second call within TTL uses cache (0 new probes, COM18 negative cached)
        now += 5000;
        const second = await discovery.discover();
        assert.strictEqual(second.length, 1);
        assert.deepStrictEqual(probeCalls, ["COM17", "COM18"]);

        // Busy port is never opened even when forced
        const busy = await discovery.discover({ force: true, busyPorts: ["com17"] });
        assert.strictEqual(busy.length, 1);
        assert.strictEqual(busy[0].port, "COM17");
        assert.deepStrictEqual(probeCalls, ["COM17", "COM18", "COM18"]);

        // Replug (new attachmentId) invalidates cache
        attachment = "arr-99";
        await discovery.discover();
        assert.deepStrictEqual(probeCalls, ["COM17", "COM18", "COM18", "COM17"]);
    });

    await scenario("Near-DAP backend supports passive discovery and port='auto' resolution", async () => {
        const cfgMap = new Map([
            ["backend", "near-dap"],
            ["nearDap.port", "auto"]
        ]);
        const mockVscode = {
            workspace: {
                getConfiguration: () => ({ get: (key, fallback) => (cfgMap.has(key) ? cfgMap.get(key) : fallback) })
            }
        };
        let discovered = [
            formatNearDapDevice({ port: "COM17", boardMode: "SLE", localMac: "E2BB006329A6", linkState: "READY" })
        ];
        const backend = createNearDapBackend(
            { _context: { workspaceState: { get: () => "stm32h7x.cfg" } } },
            {
                vscode: mockVscode,
                isSerialAvailable: () => true,
                discoverProbes: async () => discovered
            }
        );

        // Passive endpoint discovery does zero active probing before a scan/connect populates the cache.
        assert.deepStrictEqual(await backend.facets.discovery.discoverEndpoints(), []);

        // Explicit prepareOptions resolves port="auto" and populates the passive cache.
        const prepared = await backend.facets.sampling.prepareOptions({ intervalMs: 1 });
        assert.strictEqual(prepared.port, "COM17");
        const endpoints = await backend.facets.discovery.discoverEndpoints();
        assert.strictEqual(endpoints.length, 1);
        assert.strictEqual(endpoints[0].path, "COM17");

        discovered = [];
        await assert.rejects(backend.facets.sampling.prepareOptions({}), { code: "NEARDAP_NOT_FOUND" });

        discovered = [
            formatNearDapDevice({ port: "COM17", localMac: "E2BB006329A6" }),
            formatNearDapDevice({ port: "COM18", localMac: "E2826BF1714E" })
        ];
        await assert.rejects(backend.facets.sampling.prepareOptions({}), { code: "NEARDAP_AMBIGUOUS_PORT" });
    });

    await scenario(
        "ConnectedProbes shows Near-DAP card via router passive discovery and selects it via selectProbe",
        async () => {
            const nearDapDevice = formatNearDapDevice({
                port: "COM17",
                boardMode: "SLE",
                localMac: "E2BB006329A6",
                peerMac: "E2826BF1714E",
                linkState: "READY"
            });
            const stlink = {
                id: "USB\\VID_0483&PID_374B\\066BFF",
                family: "stlink",
                name: "ST-Link",
                serial: "066BFF"
            };
            const settings = new Map();
            const messages = [];
            const state = new Map([
                ["mcu.debugger", "jlink.cfg"],
                ["mcu.nearDapSelection", { mode: "sle", port: "COM17" }]
            ]);
            const vscodeMock = {
                ConfigurationTarget: { Workspace: 2 },
                workspace: {
                    getConfiguration: () => ({
                        get: (key, fallback) => (settings.has(key) ? settings.get(key) : fallback),
                        update: async (key, value) => settings.set(key, value)
                    })
                },
                window: { showInformationMessage: () => {}, showWarningMessage: async () => {} }
            };
            const Provider = loadProvider(vscodeMock);
            const provider = Object.create(Provider.prototype);
            provider._context = {
                workspaceState: {
                    get: (key) => state.get(key),
                    update: async (key, value) => {
                        if (value === undefined) state.delete(key);
                        else state.set(key, value);
                    }
                }
            };
            provider._webviewView = { webview: { postMessage: (message) => messages.push(message) } };
            provider._t = (key) => key;
            provider._assertConnectionEditable = () => {};
            provider.connectionConfigurationChanged = () => {};
            provider._showDebuggerConfig = async () => {};
            provider.updateView = async () => {};
            provider._probeDriverService = { reconcileInventory: async (v) => v };
            const { createOpenOcdBackend } = require("../src/backends/openocd");
            const registry = new BackendRegistry();
            registry.register(createOpenOcdBackend(provider, { vscode: vscodeMock }));
            registry.register(
                createNearDapBackend(provider, {
                    vscode: vscodeMock,
                    isSerialAvailable: () => true,
                    discoverProbes: async () => [nearDapDevice],
                    discoverWifiProbes: async () => []
                })
            );
            provider._backendRegistry = registry;
            provider._backendRouter = new BackendRouter({
                registry,
                getConfig: () => vscodeMock.workspace.getConfiguration("emberprobe"),
                workspaceState: provider._context.workspaceState
            });
            provider._samplingConfiguration = new SamplingConfiguration({ host: provider, vscode: vscodeMock });
            let attachments = [{ port: "COM17", attachmentId: "arrival" }];
            provider._connectedProbes.inventoryService = new ProbeInventoryService({
                listSerialAttachments: async () => attachments,
                listProbes: async () => ({ available: true, devices: [stlink] }),
                reconcile: (v) => v,
                platform: "win32",
                arch: "x64"
            });
            provider._probeConnectionService = new ProbeConnectionService({
                getConfig: () => Object.fromEntries(settings),
                getSuccessfulConnection: () => provider._connectedProbes.selection().get(),
                saveSuccessfulConnection: (value) =>
                    value === undefined
                        ? provider._connectedProbes.selection().clear()
                        : provider._connectedProbes.selection().set(value)
            });

            // Before selecting Near-DAP: contributed COM17 card appears alongside ST-Link while on OpenOCD.
            await provider._connectedProbes.refreshContributors();
            const before = await provider._connectedProbes.refresh();
            assert.ok(before.devices.some((d) => d.id === "neardap:mac:E2BB006329A6" && d.selectable === true));
            assert.ok(before.devices.some((d) => d.id === stlink.id));
            attachments = [];
            assert.ok(
                !(await provider._connectedProbes.refresh()).devices.some((d) => d.id === "neardap:mac:E2BB006329A6")
            );
            attachments = [{ port: "COM17", attachmentId: "replug" }];
            await provider._connectedProbes.refreshContributors();
            await provider._connectedProbes.refresh();

            // Clicking Near-DAP card delegates to nearDap.facets.discovery.selectProbe, switching backend -> "near-dap" in workspaceState without touching settings.json.
            const afterSelect = await provider._connectedProbes.select("neardap:mac:E2BB006329A6");
            assert.strictEqual(settings.size, 0);
            assert.strictEqual(state.get("mcu.backend"), "near-dap");
            assert.strictEqual(state.get("mcu.nearDapSelection").port, "COM17");
            assert.strictEqual(afterSelect.devices.find((d) => d.id === "neardap:mac:E2BB006329A6")?.selected, true);
            assert.strictEqual(
                afterSelect.devices.some((d) => d.id === stlink.id),
                false
            );
            attachments = [];
            const unplugged = await provider._connectedProbes.refresh();
            assert.ok(!unplugged.devices.some((d) => d.selected || d.selectable));
        }
    );

    await scenario(
        "SamplingConfiguration.selectBackend selects workspace-selected Near-DAP and sidebar renders generic fields & card actions",
        async () => {
            const fixture = createFixture();
            const quickPickCalls = [];
            fixture.vscode.window = {
                showQuickPick: async (options) => {
                    quickPickCalls.push(options);
                    return (
                        options.find((o) => o.value === "near-dap") ||
                        options.find((o) => o.toggleProbeSpecific) ||
                        null
                    );
                }
            };
            const { createOpenOcdBackend } = require("../src/backends/openocd");
            const { createProbeRsBackend } = require("../src/backends/probeRs");
            const host = {
                _context: fixture.context,
                _probeCoordinator: { anyActive: () => false },
                _assertConnectionEditable() {},
                connectionConfigurationChanged() {},
                _t: (key) => key,
                updateView: async () => {}
            };
            const registry = new BackendRegistry();
            registry.register(createOpenOcdBackend(host, { vscode: fixture.vscode }));
            registry.register(createProbeRsBackend(host, { vscode: fixture.vscode }));
            registry.register(
                createNearDapBackend(host, {
                    vscode: fixture.vscode,
                    isSerialAvailable: () => true,
                    discoverProbes: async () => [],
                    discoverWifiProbes: async () => []
                })
            );
            const router = new BackendRouter({
                registry,
                workspaceState: fixture.context.workspaceState,
                getConfig: () => fixture.vscode.workspace.getConfiguration("emberprobe")
            });
            host._backendRegistry = registry;
            host._backendRouter = router;
            const controller = new SamplingConfiguration({ host, vscode: fixture.vscode });

            assert.strictEqual(await controller.selectBackend(), true);
            assert.strictEqual(quickPickCalls.length, 2);
            assert.strictEqual(quickPickCalls[0].length, 3);
            assert.strictEqual(quickPickCalls[0][2].toggleProbeSpecific, true);
            assert.strictEqual(quickPickCalls[1].length, 4);
            assert.strictEqual(fixture.settings.has("backend"), false);
            assert.strictEqual(fixture.state.get("mcu.backend"), "near-dap");
            assert.strictEqual(controller.status().backend, "near-dap");
            assert.strictEqual(controller.status().hideDebuggerRow, true);

            // Sidebar webview renders Near-DAP configFields, hides debugger row, shows config notice button, and handles generic probeCardAction
            const page = render(
                getModernWebviewContent(
                    {
                        elf: "app.elf",
                        mcu: "stm32h7x.cfg",
                        backend: "near-dap"
                    },
                    "zh"
                )
            );
            try {
                page.assertHealthy();
                const doc = page.document;
                const status = router.status();
                page.send(status);
                const debuggerRow = doc.querySelector(".debugger-config-row");
                assert.strictEqual(debuggerRow.hidden, true);
                assert.strictEqual(
                    doc.querySelector("#mcuConfigSection > .tree .dynamic-config-field"),
                    null,
                    "Near-DAP connection is unified into Connected Probes without a duplicate tree row"
                );
                const noticeConfig = doc.getElementById("noticeConfig");
                assert.ok(noticeConfig.textContent.includes("USB 串口"));
                assert.ok(
                    !noticeConfig.textContent.includes("暂不支持 Near-DAP"),
                    "MCU Configuration must not show nearDapUnsupported notices"
                );
                assert.strictEqual(
                    doc.querySelector('[data-command="mcu-vscode.autoDetect"]').getAttribute("aria-disabled"),
                    null,
                    "Auto-detect remains available on Near-DAP"
                );

                // Once configured, MCU Configuration has no notices while unsupported features surface at their own control/panel.
                fixture.settings.set("nearDap.port", "COM17");
                const readyStatus = router.status();
                page.send(readyStatus);
                assert.strictEqual(noticeConfig.hidden, true);
                assert.strictEqual(doc.getElementById("noticeRtos").hidden, true);

                // Verify section-level nearDapUnsupported renders in that feature's area, never in MCU Configuration.
                page.send({
                    ...readyStatus,
                    capabilities: {
                        ...readyStatus.capabilities,
                        rtos: {
                            state: "unsupported",
                            backend: "near-dap",
                            providerId: "near-dap",
                            reason: "backend.nearDapUnsupported",
                            action: "switchToOpenOcd"
                        }
                    }
                });
                assert.strictEqual(noticeConfig.hidden, true);
                assert.strictEqual(doc.getElementById("noticeRtos").hidden, false);
                assert.ok(doc.getElementById("noticeRtos").textContent.includes("暂不支持 Near-DAP"));

                // Data breakpoints menu displays nearDapUnsupported on the disabled menu item instead of MCU Configuration.
                page.send(readyStatus);
                page.send({
                    type: "sidebarWatchList",
                    items: [{ name: "g_val", type: "u32" }]
                });
                await Promise.resolve();
                const watchRow = doc.querySelector('[data-breakpoint-path="g_val"]');
                assert.ok(watchRow);
                watchRow.dispatchEvent(new page.window.MouseEvent("contextmenu", { bubbles: true }));
                const bpBtn = doc.querySelector('[role="menu"] [aria-label="数据断点"] button[role="menuitem"]');
                assert.ok(bpBtn && bpBtn.disabled);
                assert.ok(bpBtn.title.includes("暂不支持 Near-DAP"));
                assert.strictEqual(noticeConfig.hidden, true);
                fixture.settings.set("nearDap.port", "");

                // Render generic contributed Near-DAP probe cards with cardActions
                page.send({
                    type: "connectedProbes",
                    debugger: "",
                    state: "unconfigured",
                    devices: [
                        {
                            id: "near-dap:COM17",
                            backendId: "near-dap",
                            icon: "wireless",
                            title: "Near-DAP",
                            detail: "星闪 · COM17 · 已配对 · -26 dBm",
                            tooltip: "连接方式：星闪无线\nUSB 串口：COM17",
                            selected: true,
                            selectable: true,
                            cardActions: [
                                {
                                    id: "configure",
                                    labelKey: "neardap.quickConfig",
                                    titleKey: "neardap.quickConfigTitle",
                                    disabledWhenBusy: true
                                }
                            ]
                        },
                        {
                            id: "neardap:wifi:192.168.1.50:4441",
                            backendId: "near-dap",
                            icon: "wifi",
                            title: "Near-DAP",
                            detail: "Wi-Fi · 192.168.1.50 · -48 dBm",
                            tooltip: "连接方式：Wi-Fi",
                            selected: false,
                            selectable: true,
                            cardActions: [
                                {
                                    id: "configure",
                                    labelKey: "neardap.quickConfig",
                                    titleKey: "neardap.quickConfigTitle",
                                    disabledWhenBusy: true
                                }
                            ]
                        }
                    ]
                });
                const cards = [...doc.querySelectorAll("#connectedProbeList > .probe-card")];
                assert.strictEqual(cards.length, 2);
                assert.strictEqual(
                    cards[0].querySelector("button.probe-alias-edit"),
                    null,
                    "Near-DAP probe cards hide the unsupported alias button"
                );
                assert.strictEqual(cards[1].querySelector("button.probe-alias-edit"), null);
                const actionBtn0 = cards[0].querySelector("button.probe-card-action");
                const actionBtn1 = cards[1].querySelector("button.probe-card-action");
                assert.ok(actionBtn0 && actionBtn1);
                assert.strictEqual(actionBtn0.textContent, "配置");

                page.messages.length = 0;
                actionBtn1.click();
                assert.deepStrictEqual(page.messages, [
                    {
                        type: "probeCardAction",
                        backendId: "near-dap",
                        deviceId: "neardap:wifi:192.168.1.50:4441",
                        actionId: "configure"
                    }
                ]);

                page.send({ type: "probeOperationStatus", operations: { liveWatch: true } });
                assert.strictEqual(actionBtn0.disabled, true);
                page.send({ type: "probeOperationStatus", operations: {} });
                assert.strictEqual(actionBtn0.disabled, false);

                // Two physical probes render as two flat cards. Only one mode can be selected.
                const wifiId = "neardap:mac:E2826BF1714E";
                const title = "Near-DAP · E2826BF1714E";
                page.send({
                    type: "connectedProbes",
                    state: "unconfigured",
                    devices: [
                        {
                            id: "neardap:mac:E2BB006329A6",
                            backendId: "near-dap",
                            title: "Near-DAP · E2BB006329A6",
                            detail: "星闪 · 对端已启用 Wi-Fi",
                            selectable: false
                        },
                        {
                            id: wifiId,
                            backendId: "near-dap",
                            title,
                            icon: "wifi",
                            detail: "Wi-Fi · 192.168.1.50",
                            selected: true,
                            selectable: true,
                            cardActions: [{ id: "configure", labelKey: "neardap.quickConfig" }]
                        }
                    ]
                });
                const list = doc.getElementById("connectedProbeList");
                assert.equal(list.children.length, 2);
                assert.equal(list.querySelectorAll("button.probe-card-main").length, 2);
                assert.equal(list.querySelectorAll(".probe-current").length, 1);
                assert.equal(list.querySelector(".selected .probe-card-main").dataset.deviceId, wifiId);
                assert.equal(list.querySelector(".selected .row-copy > span").textContent, title);
                assert.equal(list.querySelector(".probe-connection-group"), null);
                page.messages.length = 0;
                list.querySelector(".selected .probe-card-action").click();
                assert.deepStrictEqual(page.messages, [
                    { type: "probeCardAction", backendId: "near-dap", deviceId: wifiId, actionId: "configure" }
                ]);

                // Verify sidebarRoutes dispatches registered backend command and probeCardAction generically
                const routePosted = [];
                const noticesCleared = [];
                let handledCmd = "";
                let handledAction = null;
                const handler = createSidebarHandler(
                    {
                        commandHandlers: {},
                        _notices: {
                            get: () => null,
                            clear: (area, id) => noticesCleared.push([area, id]),
                            notify: () => {}
                        },
                        _backendRouter: {
                            getCommand: (cmd) =>
                                cmd === "mcu-vscode.nearDapPair"
                                    ? { id: cmd, area: "config", failureTitleKey: "notice.nearDapPairFailed" }
                                    : null,
                            hasConfigCommand: () => false,
                            handleCommand: async (cmd) => {
                                handledCmd = cmd;
                                return true;
                            }
                        },
                        _connectedProbes: {
                            runCardAction: async (msg) => {
                                handledAction = msg;
                                return true;
                            }
                        }
                    },
                    { webview: { postMessage: (msg) => routePosted.push(msg) } },
                    {}
                );
                await handler({ type: "executeCommand", cmd: "mcu-vscode.nearDapPair" });
                assert.strictEqual(handledCmd, "mcu-vscode.nearDapPair");
                assert.deepStrictEqual(noticesCleared, [["config", "mcu-vscode.nearDapPair"]]);
                assert.deepStrictEqual(routePosted, [{ type: "commandSuccess", cmd: "mcu-vscode.nearDapPair" }]);

                await handler({
                    type: "probeCardAction",
                    backendId: "near-dap",
                    deviceId: "near-dap:COM17",
                    actionId: "configure"
                });
                assert.strictEqual(handledAction.actionId, "configure");
            } finally {
                page.close();
            }
            fixture.dispose();
        }
    );

    await scenario(
        "probeNearDapPort extracts v4 58B binary & single AT+E5STAT? telemetry and discoverNearDapWifiProbes runs per-NIC UDP + mDNS + TCP",
        async () => {
            // 1. 58B v4 binary probe payload populates boardMode, sleRssi, wifiRssi, fwVersion, gitSha, swdOwner, features
            const fullStatus = Buffer.alloc(BIN_STATUS_PAYLOAD_SIZE);
            fullStatus[0] = BIN_PROTO_VERSION;
            fullStatus[1] = 0xcf;
            fullStatus.writeUInt16LE(1024, 2);
            fullStatus.writeUInt32LE(2000000, 4);
            fullStatus[8] = BIN_MODE_SLE;
            fullStatus[9] = 1;
            fullStatus[10] = 5;
            fullStatus[11] = 2;
            fullStatus[12] = 10;
            fullStatus.writeUInt16LE(12, 13);
            fullStatus.writeUInt16LE(1500, 15);
            Buffer.from("E2BB006329A6", "hex").copy(fullStatus, 17);
            Buffer.from("E2826BF1714E", "hex").copy(fullStatus, 23);
            Buffer.from("E2826BF1714E", "hex").copy(fullStatus, 29);
            fullStatus[35] = 0;
            fullStatus[36] = 4;
            fullStatus[37] = 0;
            fullStatus[38] = 48;
            fullStatus[39] = 2;
            fullStatus.writeInt8(-31, 40);
            fullStatus.writeUInt16LE(0xffff, 41);
            fullStatus[43] = 0;
            fullStatus.writeInt8(0, 44);
            Buffer.from("1b1e152\0", "ascii").copy(fullStatus, 45);
            fullStatus[53] = 3;

            const binPort = makeFakeSerialPort({ mode: "silent" });
            const origWrite = binPort.write.bind(binPort);
            let rxBuf = [];
            binPort.write = async (data) => {
                await origWrite(data);
                if (data[0] === 0xa5 && data[2] === BIN_CMD_PING) {
                    rxBuf.push(encodeBinFrame(BIN_CMD_PING, 1, fullStatus, BIN_STATUS_OK));
                }
            };
            binPort.readSome = async () => rxBuf.shift() || Buffer.alloc(0);

            const probedBin = await probeNearDapPort("COM17", {
                binaryTimeoutMs: 40,
                atTimeoutMs: 40,
                portFactory: () => binPort
            });
            assert.strictEqual(probedBin.ok, true);
            assert.strictEqual(probedBin.boardMode, "SLE");
            assert.strictEqual(probedBin.fwVersion, "0.4.0");
            assert.strictEqual(probedBin.gitSha, "1b1e152");
            assert.strictEqual(probedBin.sleRssi, -31);
            assert.strictEqual(probedBin.swdOwner, "SLE");
            assert.strictEqual(probedBin.maxStreamVars, 48);
            const devBin = formatNearDapDevice(probedBin);
            assert.strictEqual(devBin.sleRssi, -31);
            assert.strictEqual(devBin.fwVersion, "0.4.0");
            assert.strictEqual(devBin.gitSha, "1b1e152");

            // 2. Single atomic AT+E5STAT? reads mode, pin, RSSI, Wi-Fi IP, and version in 1 round-trip
            let atLines = [];
            let atCmdCount = 0;
            const atPort = {
                baud: 2000000,
                flushInput() {},
                async setBaudrate(b) {
                    this.baud = b;
                },
                async write(data) {
                    const text = Buffer.from(data).toString("ascii");
                    if (this.baud !== 115200) return;
                    if (text.includes("AT+E5STAT?")) {
                        atCmdCount++;
                        atLines.push(
                            "+E5STAT:WIFI,E2BB006329A6,0.4.0,1b1e152,OFF,NONE,E2826BF1714E,-42,READY,192.168.1.50,1,-41,WIFI,FFFF,4C6162",
                            "OK"
                        );
                    }
                },
                async readSome() {
                    await new Promise((r) => setTimeout(r, 2));
                    return Buffer.alloc(0);
                },
                async readLine() {
                    return atLines.length ? atLines.shift() : null;
                },
                async close() {}
            };
            const probedAt = await probeNearDapPort("COM17", {
                binaryTimeoutMs: 10,
                atTimeoutMs: 60,
                portFactory: () => atPort
            });
            assert.strictEqual(atCmdCount, 1, "single AT+E5STAT? round-trip");
            assert.strictEqual(probedAt.ok, true);
            assert.strictEqual(probedAt.boardMode, "WIFI");
            assert.strictEqual(probedAt.peerPinned, true);
            assert.strictEqual(probedAt.pinnedMac, "E2826BF1714E");
            assert.strictEqual(probedAt.sleRssi, -42);
            assert.strictEqual(probedAt.wifiSsid, "Lab");
            assert.strictEqual(formatNearDapDevice(probedAt).wifiEndpoint, "192.168.1.50:4441");
            assert.strictEqual(probedAt.fwVersion, "0.4.0");
            assert.strictEqual(probedAt.gitSha, "1b1e152");

            // 3. Multi-NIC UDP 4441 + mDNS 224.0.0.251:5353 + parallel TCP hint verification
            const boundAddrs = [];
            const sentTargets = [];
            let closedUdp = 0;
            const fakeUdpFactory = () => {
                const handlers = new Map();
                return {
                    on(ev, fn) {
                        handlers.set(ev, fn);
                    },
                    setBroadcast() {},
                    bind(_port, addrOrCb, maybeCb) {
                        const cb = typeof addrOrCb === "function" ? addrOrCb : maybeCb;
                        if (typeof addrOrCb === "string") boundAddrs.push(addrOrCb);
                        setImmediate(() => {
                            cb?.();
                            const onMsg = handlers.get("message");
                            onMsg?.(Buffer.from("NEARDAP!1,E2826BF1714E,192.168.1.50,4441,-62,6,0\n"), {
                                address: "192.168.1.50"
                            });
                            onMsg?.(Buffer.from("NEARDAP!1,A4C138001122,192.168.1.55,4441,-41,11,1\n"), {
                                address: "192.168.1.55"
                            });
                        });
                    },
                    send(_buf, _off, _len, port, addr) {
                        sentTargets.push(`${addr}:${port}`);
                    },
                    close() {
                        closedUdp++;
                    }
                };
            };
            const wifiProbes = await discoverNearDapWifiProbes({
                timeoutMs: 100,
                hintHosts: ["10.0.5.42:4441"],
                dgramFactory: fakeUdpFactory,
                tcpProbeFn: async (hint) =>
                    hint === "10.0.5.42:4441"
                        ? {
                              mac: "E20000112233",
                              host: "10.0.5.42",
                              port: 4441,
                              rssi: -50,
                              channel: 0,
                              busy: false,
                              state: "READY",
                              endpoint: "10.0.5.42:4441",
                              address: "10.0.5.42",
                              source: "tcp"
                          }
                        : null,
                networkInterfacesFn: () => ({
                    "Wi-Fi": [{ address: "192.168.1.100", netmask: "255.255.255.0", family: "IPv4", internal: false }],
                    Eth0: [{ address: "10.20.0.5", netmask: "255.255.255.0", family: "IPv4", internal: false }]
                })
            });
            assert.strictEqual(closedUdp, 2);
            assert.deepStrictEqual(boundAddrs.sort(), ["10.20.0.5", "192.168.1.100"]);
            assert.ok(sentTargets.includes("255.255.255.255:4441"));
            assert.ok(sentTargets.includes("192.168.1.255:4441"));
            assert.ok(sentTargets.includes("10.20.0.255:4441"));
            assert.ok(sentTargets.includes("224.0.0.251:5353"), "sends mDNS _neardap._tcp.local query");
            assert.strictEqual(wifiProbes.length, 3);
            assert.strictEqual(wifiProbes[0].mac, "A4C138001122", "stronger RSSI sorted first");
            assert.strictEqual(wifiProbes[0].rssi, -41);
            assert.strictEqual(wifiProbes[0].busy, true);
            assert.strictEqual(wifiProbes[1].host, "10.0.5.42", "routed TCP hint discovered");
            assert.strictEqual(wifiProbes[2].host, "192.168.1.50");

            // Known routed endpoints get the cold-start grace period. UDP/mDNS remain
            // bounded by the caller timeout while TCP verifies the saved hint.
            let routedProbeTimeout = 0;
            await discoverNearDapWifiProbes({
                timeoutMs: 400,
                hintHosts: ["192.168.1.231:4441"],
                dgramFactory: fakeUdpFactory,
                tcpProbeFn: async (_hint, options) => {
                    routedProbeTimeout = options.timeoutMs;
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    return {
                        mac: "E2826BF1714E",
                        host: "192.168.1.231",
                        port: 4441,
                        rssi: null,
                        channel: 0,
                        busy: false,
                        state: "READY",
                        endpoint: "192.168.1.231:4441",
                        address: "192.168.1.231",
                        source: "tcp"
                    };
                },
                networkInterfacesFn: () => ({})
            });
            assert.strictEqual(routedProbeTimeout, 1300, "routed TCP hint gets cold-start grace");

            // 4. Passive UDP 4441 READY announce listener receives unsolicited firmware broadcasts
            const announced = [];
            let announceMsgCb = null;
            let announceClosed = false;
            const listener = createPassiveWifiAnnounceListener({
                onProbe: (p) => announced.push(p),
                dgramFactory: () => ({
                    on(ev, fn) {
                        if (ev === "message") announceMsgCb = fn;
                    },
                    bind() {},
                    unref() {},
                    close() {
                        announceClosed = true;
                    }
                })
            });
            announceMsgCb(Buffer.from("NEARDAP!1,E2AA11223344,192.168.1.88,4441,-48,1,0\n"), {
                address: "192.168.1.88"
            });
            assert.strictEqual(announced.length, 1);
            assert.strictEqual(announced[0].mac, "E2AA11223344");
            assert.strictEqual(announced[0].source, "announce");
            listener.close();
            assert.strictEqual(announceClosed, true);
        }
    );

    await scenario(
        "Discovery avoids generic USB-UART probing when passive, skips probing during active leases, does not long-cache open_failed, and scanTargets skips Near-DAP",
        async () => {
            let now = 1000;
            const probed = [];
            let openShouldFail = true;
            const discovery = new NearDapDiscovery({
                platform: "win32",
                now: () => now,
                listCandidates: async () => [
                    {
                        port: "COM17",
                        id: "near-dap:COM17",
                        instanceId: "USB\\1",
                        vid: "1a86",
                        pid: "7523",
                        name: "USB-SERIAL CH340 (COM17)",
                        attachmentId: "a1"
                    },
                    {
                        port: "COM19",
                        id: "near-dap:COM19",
                        instanceId: "USB\\2",
                        vid: "1a86",
                        pid: "7523",
                        name: "Near-DAP E528H (COM19)",
                        attachmentId: "a2"
                    }
                ],
                probePort: async (port) => {
                    probed.push(port);
                    if (port === "COM17" && openShouldFail) {
                        return { ok: false, port, reason: "open_failed" };
                    }
                    return { ok: true, port, localMac: port === "COM17" ? "E2BB006329A6" : "A4C138001122" };
                }
            });

            // Passive poll (probeGeneric=false) skips generic CH340 (COM17) while still probing dedicated name (COM19).
            const passive = await discovery.discover({ probeGeneric: false });
            assert.deepStrictEqual(probed, ["COM19"]);
            assert.strictEqual(passive.length, 1);
            assert.strictEqual(passive[0].port, "COM19");

            // Active poll gets open_failed on COM17, which must NOT write a 5-minute negative cache entry.
            const firstFail = await discovery.discover({ probeGeneric: true });
            assert.deepStrictEqual(probed, ["COM19", "COM17"]);
            assert.strictEqual(firstFail.length, 1);

            openShouldFail = false;
            now += 1000; // Well within 5-minute negative TTL, yet COM17 is retried immediately!
            const recovered = await discovery.discover({ probeGeneric: true });
            assert.deepStrictEqual(probed, ["COM19", "COM17", "COM17"]);
            assert.strictEqual(recovered.length, 2);

            // skipProbing=true (e.g. during flash / chipInfo / debug lease) never probes any port and retains cached devices.
            now += 60000; // Past positive TTL
            const duringFlash = await discovery.discover({ skipProbing: true, force: true });
            assert.deepStrictEqual(probed, ["COM19", "COM17", "COM17"]);
            assert.strictEqual(duringFlash.length, 2);

            // Near-DAP passive discovery never probes during active leases, and scanTargets respects ProbeCoordinator.
            const fixture = createFixture();
            fixture.settings.set("backend", "near-dap");
            let activeScans = 0;
            const Provider = loadProvider(fixture.vscode);
            const provider = Object.create(Provider.prototype);
            provider._context = fixture.context;
            provider._probeCoordinator = new ProbeCoordinator();
            const registry = new BackendRegistry();
            registry.register(
                createNearDapBackend(provider, {
                    vscode: fixture.vscode,
                    isSerialAvailable: () => true,
                    discoverProbes: async () => {
                        activeScans++;
                        return [formatNearDapDevice({ port: "COM17", boardMode: "SLE", localMac: "E2BB006329A6" })];
                    },
                    discoverWifiProbes: async () => []
                })
            );
            provider._backendRegistry = registry;
            provider._backendRouter = new BackendRouter({
                registry,
                getConfig: () => fixture.vscode.workspace.getConfiguration("emberprobe")
            });
            provider._samplingConfiguration = new SamplingConfiguration({ host: provider, vscode: fixture.vscode });
            provider._connectedProbes.inventoryService = new ProbeInventoryService({
                listProbes: async () => ({ available: true, devices: [] }),
                reconcile: (v) => v
            });

            const flashLease = provider._probeCoordinator.acquire("download");
            try {
                await provider._connectedProbes.scan();
                assert.strictEqual(activeScans, 0, "passive scan never triggers serial probing while busy");
                const busyScan = await provider._connectedProbes.scanTargets({});
                assert.strictEqual(busyScan.state, "unavailable");
                assert.strictEqual(busyScan.reason, "PROBE_BUSY");
            } finally {
                flashLease.release();
            }

            await fixture.context.workspaceState.update(CACHE_KEYS.mcuCore, "stm32h7x.cfg");
            const completeScan = await provider._connectedProbes.scanTargets({});
            assert.strictEqual(completeScan.state, "complete");
            assert.strictEqual(activeScans, 1);

            // Auto-detect on Near-DAP populates ELF and OpenOCD target without probing or writing the hidden debugger row.
            await fixture.context.workspaceState.update(CACHE_KEYS.mcuCore, "");
            await fixture.context.workspaceState.update(CACHE_KEYS.debugger, "");
            let usbProbeCalled = false;
            const autoHost = {
                _context: fixture.context,
                _backendRouter: provider._backendRouter,
                _probeConnectionService: {
                    detectProbe: async () => {
                        usbProbeCalled = true;
                        return { candidates: ["stlink.cfg"] };
                    }
                },
                _cubemxConfiguration: { detectIoc: async () => "" },
                _elfView: { refreshBindings: async () => {} },
                _notices: { notify: () => {} },
                _connectedProbes: { refresh: async () => {}, reveal: () => {} },
                _assertConnectionEditable: () => {},
                connectionConfigurationChanged: () => {},
                updateView: async () => {},
                _t: (k) => k
            };
            const autoResult = await detectScriptWorkspace(
                autoHost,
                fixture.vscode,
                true,
                async (_v, opts) => {
                    const probe = await opts.detectProbe();
                    assert.deepStrictEqual(probe, { candidates: [] });
                    return { elf: "build/app.elf", mcu: "stm32h7x.cfg", debugger: "stlink.cfg" };
                },
                async () => ({ targets: ["stm32h7x.cfg"], interfaces: ["stlink.cfg"] })
            );
            assert.strictEqual(usbProbeCalled, false);
            assert.strictEqual(autoResult.mcu, "stm32h7x.cfg");
            assert.strictEqual(fixture.context.workspaceState.get(CACHE_KEYS.mcuCore), "stm32h7x.cfg");
            assert.strictEqual(fixture.context.workspaceState.get(CACHE_KEYS.debugger), "");

            // ConfigurationStore rejects unsafe nearDap.port values and requires confirmation for nearDap.memoryAp.
            assert.ok(HOST_CONFIRMATION_KEYS.has("nearDap.memoryAp"));
            const store = new ConfigurationStore({
                vscode: fixture.vscode,
                context: fixture.context,
                cacheKeys: CACHE_KEYS,
                cleanPath: (p) => p,
                isSafeCfg: () => true
            });
            await assert.rejects(store.update({ "nearDap.port": "\\\\.\\PhysicalDrive0" }), {
                code: "INVALID_CONFIG_VALUE"
            });
            await assert.rejects(store.update({ "nearDap.port": "/dev/sda" }), {
                code: "INVALID_CONFIG_VALUE"
            });
            fixture.dispose();
        }
    );

    await scenario(
        "Near-DAP detectConnectedHardware queries live USB serial and LAN Wi-Fi without stale TTL cache and respects busy state",
        async () => {
            const fixture = createFixture();
            const clock = new FakeClock();
            let serialBoards = [];
            let wifiBoards = [];
            let serialCalls = 0;
            let wifiCalls = 0;
            let busy = false;
            const host = {
                _context: fixture.context,
                _probeCoordinator: { anyActive: () => busy },
                _sampling: { session: null },
                _t: (k) => k
            };
            const backend = createNearDapBackend(host, {
                vscode: fixture.vscode,
                clock,
                isSerialAvailable: () => true,
                discoverProbes: async () => {
                    serialCalls++;
                    return serialBoards;
                },
                discoverWifiProbes: async () => {
                    wifiCalls++;
                    return wifiBoards;
                }
            });

            assert.strictEqual(backend.probeSpecific, true);
            assert.strictEqual(backend.descriptionKey, "backend.specificProbesOnly");

            // Neither serial nor Wi-Fi connected
            assert.strictEqual(await backend.facets.discovery.detectConnectedHardware({ timeoutMs: 400 }), false);
            assert.strictEqual(serialCalls, 1);
            assert.strictEqual(wifiCalls, 1);

            // Newly online LAN Wi-Fi board is detected immediately (no stale 10s TTL)
            wifiBoards = [{ endpoint: "192.168.1.55:4441", address: "192.168.1.55", mac: "AA1122334455", rssi: -52 }];
            assert.strictEqual(await backend.facets.discovery.detectConnectedHardware({ timeoutMs: 400 }), true);
            assert.strictEqual(serialCalls, 2);
            assert.strictEqual(wifiCalls, 2);

            // Busy probe skips active probing and reuses live registry state
            busy = true;
            assert.strictEqual(await backend.facets.discovery.detectConnectedHardware({ timeoutMs: 400 }), true);
            assert.strictEqual(serialCalls, 2);
            assert.strictEqual(wifiCalls, 2);

            // USB serial board detected on fresh probe
            busy = false;
            wifiBoards = [];
            serialBoards = [{ port: "COM17", boardMode: "SLE", localMac: "E2BB006329A6" }];
            assert.strictEqual(await backend.facets.discovery.detectConnectedHardware({ timeoutMs: 400 }), true);

            // Active Near-DAP session returns true immediately without extra probing
            const callsBeforeActive = serialCalls + wifiCalls;
            host._sampling.session = { options: { backendId: "near-dap" } };
            assert.strictEqual(await backend.facets.discovery.detectConnectedHardware({ timeoutMs: 400 }), true);
            assert.strictEqual(serialCalls + wifiCalls, callsBeforeActive);

            fixture.dispose();
        }
    );

    await scenario(
        "probeNearDapPort retries AT+E5STAT? on Linux tty ports while WS63 finishes CH340 open-reset boot",
        async () => {
            let now = 1000;
            const clock = { now: () => now, monotonicMs: () => now };
            let baud = 2000000;
            let statQueries = 0;
            const rxLines = [];
            let closed = false;
            const linuxResetPort = {
                flushInput() {},
                async setBaudrate(next) {
                    baud = next;
                },
                async write(data) {
                    if (baud !== 115200) return;
                    const text = Buffer.from(data).toString("ascii");
                    if (text.includes("AT+E5STAT?")) {
                        statQueries++;
                        if (statQueries === 1) {
                            rxLines.push("boot.", "E528H Near-DAP unified ready: SWDIO RX1, SWCLK IO12, pkt=1024");
                        } else {
                            rxLines.push(
                                "+E5STAT:SLE,E2BB006329A6,0.4.0,50c7c49,SCAN,NONE,E2826BF1714E,0,OFF,0.0.0.0,0,0,NONE,FFFF,NONE",
                                "OK"
                            );
                        }
                    }
                },
                async readSome() {
                    now += 30;
                    return Buffer.alloc(0);
                },
                async readLine(timeoutMs) {
                    if (rxLines.length) {
                        now += 10;
                        return rxLines.shift();
                    }
                    now += timeoutMs;
                    return null;
                },
                async close() {
                    closed = true;
                }
            };

            const res = await probeNearDapPort("/dev/ttyUSB0", {
                clock,
                portFactory: () => linuxResetPort
            });
            assert.strictEqual(res.ok, true);
            assert.strictEqual(res.inBinary, false);
            assert.strictEqual(statQueries, 2, "retried AT+E5STAT? after initial ROM boot lines");
            assert.strictEqual(res.localMac, "E2BB006329A6");
            assert.strictEqual(res.peerPinned, true);
            assert.strictEqual(res.pinnedMac, "E2826BF1714E");
            assert.strictEqual(res.fwVersion, "0.4.0");
            assert.strictEqual(res.gitSha, "50c7c49");
            assert.strictEqual(closed, true);
        }
    );

    await scenario("Explicit scan follows Wi-Fi startup on the same reset-prone UART with a bounded wait", async () => {
        const port = "/dev/ttyUSB0";
        const run = async (force, states) => {
            const clock = new FakeClock();
            const lines = [];
            let opened = 0,
                closed = 0,
                polls = 0;
            const serial = {
                async setBaudrate() {},
                async readSome() {
                    clock.time += 100;
                    return Buffer.alloc(0);
                },
                async readLine() {
                    return lines.shift() ?? null;
                },
                async write(data) {
                    const cmd = data.toString("ascii").trim();
                    if (cmd === "AT+E5STAT?") {
                        const state = states[Math.min(polls++, states.length - 1)];
                        const ip = state === "READY" ? "192.168.1.231" : "0.0.0.0";
                        lines.push(
                            `+E5STAT:WIFI,E2826BF1714E,0.4.0,ca43367,OFF,NONE,E2BB006329A6,0,${state},${ip},1,0,NONE,FFFF,4C6162`,
                            "OK"
                        );
                    } else if (cmd.startsWith("AT")) throw Error("Unexpected AT command " + cmd);
                },
                async close() {
                    closed++;
                }
            };
            const scan = new NearDapDiscovery({
                listCandidates: async () => [{ port }],
                probePort: (name, options) =>
                    probeNearDapPort(name, {
                        ...options,
                        clock,
                        portFactory: () => {
                            opened++;
                            return serial;
                        }
                    })
            }).discover({ force });
            await clock.advance(100); // binary ping timeout, then the AT handshake
            await clock.advance(12000);
            assert.equal(opened, 1);
            assert.equal(closed, 1);
            const [device] = await scan;
            return { device, polls };
        };
        const success = await run(true, ["RETRY", "JOINING", "DHCP", "READY"]);
        assert.equal(success.device.wifiState, "READY");
        assert.equal(success.device.wifiEndpoint, "192.168.1.231:4441");
        assert.equal(success.polls, 4);
        const failed = await run(true, ["RETRY"]);
        assert.ok(failed.polls > 1 && failed.polls <= 22);
        assert.equal(failed.device.wifiState, "RETRY");
        assert.equal(failed.device.wifiEndpoint, "");
        const quick = await run(false, ["JOINING"]);
        assert.equal(quick.polls, 1);
    });

    console.log("Near-DAP discovery and sidebar integration tests passed");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
