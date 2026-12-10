"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { render } = require("./helpers/render-webview");
const { loadProvider } = require("./helpers/load-provider");
const { createFixture } = require("./helpers/service-fixture");
const { getModernWebviewContent } = require("../src/modernView");
const { createSidebarHandler } = require("../src/controllers/sidebarRoutes");
const { ProbeInventoryService } = require("../src/services/probeInventoryService");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { SamplingConfiguration } = require("../src/services/samplingConfiguration");
const { createNearDapBackend } = require("../src/backends/nearDap");
const { BackendRegistry } = require("../src/backends/registry");
const { BackendRouter } = require("../src/backends/router");
const {
    BIN_CMD_PING,
    BIN_STATUS_OK,
    BIN_STATUS_PAYLOAD_SIZE,
    BIN_STATUS_V2_FULL_PAYLOAD_SIZE,
    encodeBinFrame
} = require("../src/nearDapProtocol");
const {
    NearDapDiscovery,
    isNearDapSerialCandidate,
    extractComPort,
    parseAtRoleLine,
    listWindowsSerialCandidates,
    listLinuxSerialCandidates,
    probeNearDapPort,
    formatNearDapDevice,
    discoverNearDapWifiProbes
} = require("../src/nearDapDiscovery");

function makeBinStatusPayload({ localMac = "E2BB006329A6", peerMac = "E2826BF1714E" } = {}) {
    const payload = Buffer.alloc(BIN_STATUS_PAYLOAD_SIZE);
    payload[0] = 1; // protoVer
    payload[1] = 0x01 | 0x02 | 0x04 | 0x40 | 0x80; // sleEnabled|connected|hostReady|pipelined|streamSupported
    payload.writeUInt16LE(512, 2);
    payload.writeUInt32LE(2000000, 4);
    payload[8] = 0; // AUTO
    payload[9] = 1; // HOST
    payload[10] = 5; // READY
    payload[11] = 2; // 4M
    payload[12] = 10; // MCS10
    payload.writeUInt16LE(100, 13); // 12.5 ms
    payload.writeUInt16LE(1500, 15);
    Buffer.from(localMac, "hex").copy(payload, 17);
    Buffer.from(peerMac, "hex").copy(payload, 23);
    return payload;
}

function makeFakeSerialPort({ mode = "at", roleLine = "+E5ROLE:AUTO,HOST,READY,E2BB006329A6,E2826BF1714E" } = {}) {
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
            } else if (mode === "at" && baud === 115200 && buf.toString("ascii").includes("AT+E5ROLE?")) {
                rxQueue.push(Buffer.from(`${roleLine}\r\nOK\r\n`, "ascii"));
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
    await scenario("Candidate filters match USB-UART bridges and skip Bluetooth/ACPI ports", () => {
        assert.strictEqual(
            isNearDapSerialCandidate({ vid: "1a86", pid: "7523", name: "USB-SERIAL CH340 (COM17)" }),
            true
        );
        assert.strictEqual(isNearDapSerialCandidate({ vid: "10c4", pid: "ea60", name: "CP2102 (COM9)" }), true);
        assert.strictEqual(isNearDapSerialCandidate({ vid: "dead", pid: "beef", name: "Generic USB Hub" }), false);
        assert.strictEqual(extractComPort("USB-SERIAL CH340 (COM17)"), "COM17");
        assert.strictEqual(extractComPort("No Port Here"), "");

        const parsed = parseAtRoleLine("  +E5ROLE:AUTO,HOST,READY,E2BB006329A6,E2826BF1714E  ");
        assert.deepStrictEqual(parsed, {
            savedMode: "AUTO",
            activeRole: "HOST",
            linkState: "READY",
            localMac: "E2BB006329A6",
            peerMac: "E2826BF1714E"
        });
        assert.strictEqual(parseAtRoleLine("OK"), null);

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
        const found = await listLinuxSerialCandidates({
            sysClassTty: "/sys/class/tty",
            readdir: async () => ["ttyS0", "ttyUSB0", "ttyACM0"],
            realpath: async (p) =>
                p.includes("ttyUSB0") ? "/sys/devices/usb1/1-1/1-1:1.0/ttyUSB0" : "/sys/devices/usb1/1-2/1-2:1.0",
            readFile: async (file) => {
                const key = file.replace(/\\/g, "/");
                if (Object.hasOwn(files, key)) return files[key];
                throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            }
        });
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0].port, "/dev/ttyUSB0");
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

    await scenario("Near-DAP backend supports port='auto' resolution and endpoint discovery", async () => {
        const cfgMap = new Map([["nearDap.port", "auto"]]);
        const mockVscode = {
            workspace: {
                getConfiguration: () => ({ get: (key, fallback) => (cfgMap.has(key) ? cfgMap.get(key) : fallback) })
            }
        };
        let discovered = [formatNearDapDevice({ port: "COM17", localMac: "E2BB006329A6", linkState: "READY" })];
        const backend = createNearDapBackend(
            { _context: { workspaceState: { get: () => "stm32h7x.cfg" } } },
            {
                vscode: mockVscode,
                isSerialAvailable: () => true,
                discoverProbes: async () => discovered
            }
        );

        const endpoints = await backend.facets.discovery.discoverEndpoints();
        assert.strictEqual(endpoints.length, 1);
        assert.strictEqual(endpoints[0].path, "COM17");

        const prepared = await backend.facets.sampling.prepareOptions({ intervalMs: 1 });
        assert.strictEqual(prepared.port, "COM17");

        discovered = [];
        await assert.rejects(backend.facets.sampling.prepareOptions({}), { code: "NEARDAP_NOT_FOUND" });

        discovered = [
            formatNearDapDevice({ port: "COM17", localMac: "E2BB006329A6" }),
            formatNearDapDevice({ port: "COM18", localMac: "E2BB006329A7" })
        ];
        await assert.rejects(backend.facets.sampling.prepareOptions({}), { code: "NEARDAP_AMBIGUOUS_PORT" });
    });

    await scenario("ConnectedProbes lists Near-DAP, selects it on click, and clears on USB probe pick", async () => {
        const nearDapDevice = formatNearDapDevice({
            port: "COM17",
            localMac: "E2BB006329A6",
            peerMac: "E2826BF1714E",
            linkState: "READY"
        });
        const stlink = { id: "USB\\VID_0483&PID_374B\\066BFF", family: "stlink", name: "ST-Link", serial: "066BFF" };
        const settings = new Map([
            ["probeSerial", "20781318"],
            ["nearDap.port", ""]
        ]);
        const messages = [];
        const state = new Map([["mcu.debugger", "jlink.cfg"]]);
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
        provider._connectedProbes._listNearDap = async () => [nearDapDevice];
        provider._connectedProbes.inventoryService = new ProbeInventoryService({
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

        // Before selecting Near-DAP: COM17 appears in the list alongside ST-Link
        const before = await provider._connectedProbes.refresh();
        assert.ok(before.devices.some((d) => d.id === "near-dap:COM17" && d.selectable === true));

        // Clicking Near-DAP card writes emberprobe.nearDap.port = "COM17" and marks it selected (clearing absent J-Link error)
        const afterSelect = await provider._connectedProbes.select("near-dap:COM17");
        assert.strictEqual(settings.get("nearDap.port"), "COM17");
        assert.strictEqual(afterSelect.state, "selected");
        assert.strictEqual(afterSelect.deviceId, "near-dap:COM17");
        assert.strictEqual(afterSelect.error, null);
        assert.strictEqual(afterSelect.devices.find((d) => d.id === "near-dap:COM17")?.selected, true);

        // Clicking ST-Link clears emberprobe.nearDap.port back to ""
        await provider._connectedProbes.select(stlink.id);
        assert.strictEqual(settings.get("nearDap.port"), "");
    });

    await scenario(
        "SamplingConfiguration.selectBackend supports mode-first Near-DAP setup (SLE/Wired) and sidebar renders mode-aware UI",
        async () => {
            const fixture = createFixture();
            const quickPickCalls = [];
            const quickPickQueue = [
                (options) => options.find((o) => o.value === "near-dap"),
                (options) => options.find((o) => o.kind === "sle"),
                (options) => options.find((o) => o.value === "near-dap"),
                (options) => options.find((o) => o.kind === "wired")
            ];
            fixture.vscode.QuickPickItemKind = { Separator: -1, Default: 0 };
            fixture.vscode.window = {
                showQuickPick: async (options) => {
                    quickPickCalls.push(options);
                    const pick = quickPickQueue.shift();
                    return pick ? pick(options) : null;
                }
            };
            const registry = new BackendRegistry();
            registry.register({
                id: "openocd",
                displayName: "OpenOCD",
                activationMode: "workspace-selected",
                transportKinds: ["usb"],
                facets: { sampling: { createSession: () => ({}) } }
            });
            registry.register(
                createNearDapBackend(
                    { _context: { workspaceState: { get: () => "stm32h7x.cfg" } } },
                    { vscode: fixture.vscode, isSerialAvailable: () => true }
                )
            );
            const router = new BackendRouter({
                registry,
                getConfig: () => fixture.vscode.workspace.getConfiguration("emberprobe")
            });
            const host = {
                _backendRouter: router,
                _probeCoordinator: { anyActive: () => false },
                _assertConnectionEditable() {},
                _connectedProbes: {
                    _scanNearDap: async () => [
                        formatNearDapDevice({ port: "COM17", localMac: "E2BB006329A6", linkState: "READY" })
                    ],
                    refresh: async () => {}
                },
                connectionConfigurationChanged() {},
                _t: (key) => key,
                updateView: async () => {}
            };
            const controller = new SamplingConfiguration({ host, vscode: fixture.vscode });

            // 1. Choose NearLink wireless (sle)
            assert.strictEqual(await controller.selectBackend(), true);
            assert.strictEqual(quickPickCalls[0].length, 3);
            const modeMenu = quickPickCalls[1];
            const selectableModes = modeMenu.filter((item) => item.kind !== -1).map((item) => item.kind);
            assert.deepStrictEqual(selectableModes, ["sle", "wired", "wifi", "pair", "identify", "reboot", "stopWifi"]);
            assert.strictEqual(fixture.settings.get("nearDap.mode"), "sle");
            assert.strictEqual(fixture.settings.get("nearDap.port"), "COM17");
            assert.strictEqual(controller.status().nearDapMode, "sle");
            assert.strictEqual(controller.status().nearDapPort, "COM17");

            // 2. Switch cleanly to USB Wired Direct (wired)
            assert.strictEqual(await controller.selectBackend(), true);
            assert.strictEqual(fixture.settings.get("nearDap.mode"), "wired");
            assert.strictEqual(fixture.settings.get("nearDap.port"), "COM17");
            assert.strictEqual(controller.status().nearDapMode, "wired");

            // 3. Full sidebar webview renders localized Near-DAP mode, summary, probe cards, and quick-config button
            const page = render(
                getModernWebviewContent(
                    {
                        elf: "app.elf",
                        mcu: "stm32h7x.cfg",
                        backend: "openocd",
                        nearDapMode: "sle",
                        nearDapPort: "COM17",
                        nearDapLabel: "COM17"
                    },
                    "zh"
                )
            );
            try {
                page.assertHealthy();
                const doc = page.document;
                const backendSmall = doc.querySelector('[data-command="mcu-vscode.selectBackend"] small');
                const summary = doc.getElementById("mcuConfigSummary");
                assert.strictEqual(backendSmall.textContent, "Near-DAP · 星闪无线 · COM17");
                assert.strictEqual(summary.textContent, "STM32H7x · Near-DAP · 星闪");

                // Switch to wired mode -> sidebar updates clearly
                page.send({
                    type: "backendStatus",
                    backend: "openocd",
                    nearDapMode: "wired",
                    nearDapPort: "COM17",
                    capabilities: {}
                });
                assert.strictEqual(backendSmall.textContent, "Near-DAP · USB 有线 · COM17");
                assert.strictEqual(summary.textContent, "STM32H7x · Near-DAP · 有线");

                // Auto port label
                page.send({
                    type: "backendStatus",
                    backend: "openocd",
                    nearDapMode: "sle",
                    nearDapPort: "auto",
                    capabilities: {}
                });
                assert.strictEqual(backendSmall.textContent, "Near-DAP · 星闪无线 · 自动识别");

                // Language switch re-localizes backend row and summary
                page.send({ type: "setLang", lang: "en" });
                assert.strictEqual(backendSmall.textContent, "Near-DAP · NearLink · Auto");
                assert.strictEqual(summary.textContent, "STM32H7x · Near-DAP · NearLink");
                page.send({ type: "setLang", lang: "zh" });

                // Render Connected Probes with Near-DAP (selected SLE, unselected serial, Wi-Fi) + ST-Link
                page.send({
                    type: "connectedProbes",
                    debugger: "",
                    family: "near-dap",
                    nearDapMode: "sle",
                    state: "selected",
                    source: "setting",
                    deviceId: "near-dap:COM17",
                    devices: [
                        {
                            id: "near-dap:COM17",
                            family: "near-dap",
                            port: "COM17",
                            localMac: "E2BB006329A6",
                            peerMac: "E2826BF1714E",
                            pinnedMac: "E2826BF1714E",
                            peerPinned: true,
                            linkState: "READY",
                            txPhy: "4M",
                            sleRssi: -26,
                            fwVersion: "0.2.0",
                            gitSha: "1b1e152",
                            swdOwner: "SLE",
                            connectionMode: "sle",
                            transportKind: "serial",
                            selected: true,
                            selectable: true
                        },
                        {
                            id: "near-dap:COM18",
                            family: "near-dap",
                            port: "COM18",
                            localMac: "A4C138001122",
                            linkState: "SCAN",
                            sleRssi: null,
                            connectionMode: "",
                            transportKind: "serial",
                            selected: false,
                            selectable: true
                        },
                        {
                            id: "USB\\VID_0483&PID_374B\\066BFF",
                            family: "stlink",
                            name: "ST-Link",
                            serial: "066BFF",
                            trustedSerial: "066BFF",
                            defaultConfig: "stlink.cfg",
                            selected: false,
                            selectable: true
                        }
                    ]
                });
                const cards = [...doc.querySelectorAll("#connectedProbeList > .probe-card")];
                assert.strictEqual(cards.length, 3);
                assert.strictEqual(cards[0].querySelector(".row-copy small").textContent, "星闪 · 已配对 · 极强");
                assert.ok(cards[0].title.includes("E2BB006329A6"), "full MAC stays in tooltip");
                assert.ok(cards[0].title.includes("COM17"), "USB port stays in tooltip");
                assert.ok(cards[0].title.includes("-26 dBm"), "exact dBm stays in tooltip");
                assert.ok(cards[0].title.includes("v0.2.0 (1b1e152)"), "firmware version and SHA stay in tooltip");
                assert.ok(cards[0].title.includes("SLE"), "SWD owner stays in tooltip");
                assert.strictEqual(cards[1].querySelector(".row-copy small").textContent, "星闪 · 未配对 · 不可用");
                const cfgBtn0 = cards[0].querySelector("button.probe-near-dap-config");
                const cfgBtn1 = cards[1].querySelector("button.probe-near-dap-config");
                assert.ok(cfgBtn0 && cfgBtn1, "each Near-DAP card carries a quick-config button on the right");
                assert.strictEqual(cfgBtn0.textContent, "配置");
                assert.strictEqual(
                    cards[0].lastElementChild,
                    cfgBtn0,
                    "quick-config button sits on the right edge of the Near-DAP card"
                );
                assert.strictEqual(
                    cards[2].querySelector("button.probe-near-dap-config"),
                    null,
                    "non-Near-DAP cards have no Near-DAP config button"
                );

                // Clicking quick-config button sends configureNearDap without triggering selectConnectedProbe
                page.messages.length = 0;
                cfgBtn1.click();
                assert.deepStrictEqual(page.messages, [
                    {
                        type: "configureNearDap",
                        deviceId: "near-dap:COM18",
                        port: "COM18",
                        transportKind: "serial"
                    }
                ]);

                // Active probe operation disables the quick-config button
                page.send({ type: "probeOperationStatus", operations: { liveWatch: true } });
                assert.strictEqual(cfgBtn0.disabled, true);
                assert.strictEqual(cfgBtn1.disabled, true);
                page.messages.length = 0;
                cfgBtn1.click();
                assert.strictEqual(page.messages.length, 0);
                page.send({ type: "probeOperationStatus", operations: {} });
                assert.strictEqual(cfgBtn0.disabled, false);

                // Wired mode card and absent Near-DAP card render cleanly with quick-config button
                page.send({
                    type: "connectedProbes",
                    debugger: "",
                    family: "near-dap",
                    nearDapMode: "wired",
                    state: "selected",
                    source: "setting",
                    deviceId: "near-dap:COM17",
                    devices: [
                        {
                            id: "near-dap:COM17",
                            family: "near-dap",
                            port: "COM17",
                            connectionMode: "wired",
                            transportKind: "serial",
                            selected: true,
                            selectable: true
                        }
                    ]
                });
                assert.strictEqual(
                    doc.querySelector("#connectedProbeList .probe-card .row-copy small").textContent,
                    "有线 · 不可用"
                );

                // Verify all 5 RSSI tiers + Wi-Fi (no pairing info shown) in both zh and en
                page.send({
                    type: "connectedProbes",
                    debugger: "",
                    family: "near-dap",
                    nearDapMode: "sle",
                    state: "selected",
                    source: "setting",
                    deviceId: "near-dap:COM17",
                    devices: [
                        {
                            id: "near-dap:COM17",
                            family: "near-dap",
                            port: "COM17",
                            linkState: "READY",
                            sleRssi: -62,
                            connectionMode: "sle",
                            selected: true,
                            selectable: true
                        },
                        {
                            id: "near-dap:COM18",
                            family: "near-dap",
                            port: "COM18",
                            linkState: "READY",
                            sleRssi: -75,
                            connectionMode: "sle",
                            selected: false,
                            selectable: true
                        },
                        {
                            id: "near-dap:COM19",
                            family: "near-dap",
                            port: "COM19",
                            linkState: "READY",
                            sleRssi: -90,
                            connectionMode: "sle",
                            selected: false,
                            selectable: true
                        },
                        {
                            id: "near-dap:wifi:192.168.1.50:4441",
                            family: "near-dap",
                            wifiEndpoint: "192.168.1.50:4441",
                            wifiAddress: "192.168.1.50",
                            wifiRssi: -48,
                            peerPinned: true,
                            linkState: "READY",
                            connectionMode: "wifi",
                            transportKind: "tcp",
                            selected: false,
                            selectable: true
                        },
                        {
                            id: "near-dap:wifi:192.168.1.51:4441",
                            family: "near-dap",
                            wifiEndpoint: "192.168.1.51:4441",
                            wifiAddress: "192.168.1.51",
                            wifiRssi: null,
                            connectionMode: "wifi",
                            transportKind: "tcp",
                            selected: false,
                            selectable: true
                        }
                    ]
                });
                const tierCards = [...doc.querySelectorAll("#connectedProbeList > .probe-card")];
                assert.deepStrictEqual(
                    tierCards.map((c) => c.querySelector(".row-copy small").textContent),
                    [
                        "星闪 · 已配对 · 良好",
                        "星闪 · 已配对 · 一般",
                        "星闪 · 已配对 · 较弱",
                        "Wi-Fi · 极强",
                        "Wi-Fi · 不可用"
                    ]
                );
                page.send({ type: "setLang", lang: "en" });
                assert.deepStrictEqual(
                    [...doc.querySelectorAll("#connectedProbeList > .probe-card")].map(
                        (c) => c.querySelector(".row-copy small").textContent
                    ),
                    [
                        "NearLink · Paired · Good",
                        "NearLink · Paired · Fair",
                        "NearLink · Paired · Weak",
                        "Wi-Fi · Excellent",
                        "Wi-Fi · Unavailable"
                    ]
                );
                page.send({ type: "setLang", lang: "zh" });

                page.send({
                    type: "connectedProbes",
                    debugger: "",
                    family: "near-dap",
                    nearDapMode: "sle",
                    state: "absent",
                    probeSerial: "COM17",
                    devices: []
                });
                const absentCard = doc.querySelector("#connectedProbeList .probe-card");
                assert.strictEqual(absentCard.querySelector(".row-copy small").textContent, "星闪无线 · COM17");
                assert.ok(absentCard.querySelector("button.probe-near-dap-config"));

                // Verify sidebarRoutes.configureNearDap sanitizes message and posts command completion
                const routePosted = [];
                let receivedContext = null;
                const noticesCleared = [];
                const handler = createSidebarHandler(
                    {
                        _notices: {
                            get: () => null,
                            clear: (area, id) => noticesCleared.push([area, id]),
                            notify: () => {}
                        },
                        _nearDapActions: {
                            configureConnection: async (ctx) => {
                                receivedContext = ctx;
                                return true;
                            }
                        }
                    },
                    { webview: { postMessage: (msg) => routePosted.push(msg) } },
                    {}
                );
                await handler({
                    type: "configureNearDap",
                    deviceId: "near-dap:COM18",
                    port: "COM18",
                    transportKind: "serial"
                });
                assert.deepStrictEqual(receivedContext, {
                    deviceId: "near-dap:COM18",
                    port: "COM18",
                    transportKind: "serial"
                });
                assert.deepStrictEqual(noticesCleared, [["config", "mcu-vscode.nearDapConfigure"]]);
                assert.deepStrictEqual(routePosted, [{ type: "commandSuccess", cmd: "mcu-vscode.nearDapConfigure" }]);
            } finally {
                page.close();
            }
        }
    );

    await scenario(
        "probeNearDapPort extracts v0.2+ 53B binary & AT telemetry and discoverNearDapWifiProbes broadcasts UDP 4441",
        async () => {
            // 1. 53B binary probe payload populates sleRssi, wifiRssi, fwVersion, gitSha, swdOwner, features
            const fullStatus = Buffer.alloc(BIN_STATUS_V2_FULL_PAYLOAD_SIZE);
            fullStatus[0] = 2;
            fullStatus[1] = 0xcf;
            fullStatus.writeUInt16LE(512, 2);
            fullStatus.writeUInt32LE(2000000, 4);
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
            fullStatus[36] = 2;
            fullStatus[37] = 0;
            fullStatus[38] = 48;
            fullStatus[39] = 2;
            fullStatus.writeInt8(-31, 40);
            fullStatus.writeUInt16LE(0x007f, 41);
            fullStatus[43] = 0;
            fullStatus.writeInt8(0, 44);
            Buffer.from("1b1e152\0", "ascii").copy(fullStatus, 45);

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
            assert.strictEqual(probedBin.fwVersion, "0.2.0");
            assert.strictEqual(probedBin.gitSha, "1b1e152");
            assert.strictEqual(probedBin.sleRssi, -31);
            assert.strictEqual(probedBin.swdOwner, "SLE");
            assert.strictEqual(probedBin.maxStreamVars, 48);
            const devBin = formatNearDapDevice(probedBin);
            assert.strictEqual(devBin.sleRssi, -31);
            assert.strictEqual(devBin.fwVersion, "0.2.0");
            assert.strictEqual(devBin.gitSha, "1b1e152");

            // 2. AT mode probe also reads optional AT+E5PEER? and AT+E5VER?
            let atLines = [];
            const atPort = {
                baud: 2000000,
                flushInput() {},
                async setBaudrate(b) {
                    this.baud = b;
                },
                async write(data) {
                    const text = Buffer.from(data).toString("ascii");
                    if (this.baud !== 115200) return;
                    if (text.includes("AT+E5ROLE?")) {
                        atLines.push("+E5ROLE:AUTO,HOST,READY,E2BB006329A6,E2826BF1714E", "OK");
                    } else if (text.includes("AT+E5PEER?")) {
                        atLines.push("+E5PEER:E2826BF1714E", "OK");
                    } else if (text.includes("AT+E5VER?")) {
                        atLines.push("+E5VER:0.2.0,2,512,48,SLE,-42,007F,OFF,0,1b1e152", "OK");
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
            assert.strictEqual(probedAt.ok, true);
            assert.strictEqual(probedAt.peerPinned, true);
            assert.strictEqual(probedAt.pinnedMac, "E2826BF1714E");
            assert.strictEqual(probedAt.sleRssi, -42);
            assert.strictEqual(probedAt.fwVersion, "0.2.0");
            assert.strictEqual(probedAt.gitSha, "1b1e152");

            // 3. UDP 4441 LAN discovery broadcasts to global + subnet broadcast and sorts replies by RSSI
            const sentTargets = [];
            let closedUdp = false;
            const fakeUdpFactory = () => {
                const handlers = new Map();
                return {
                    on(ev, fn) {
                        handlers.set(ev, fn);
                    },
                    setBroadcast() {},
                    bind(_port, cb) {
                        setImmediate(() => {
                            cb();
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
                        closedUdp = true;
                    }
                };
            };
            const wifiProbes = await discoverNearDapWifiProbes({
                timeoutMs: 100,
                dgramFactory: fakeUdpFactory,
                networkInterfacesFn: () => ({
                    "Wi-Fi": [{ address: "192.168.1.100", netmask: "255.255.255.0", family: "IPv4", internal: false }]
                })
            });
            assert.strictEqual(closedUdp, true);
            assert.ok(sentTargets.includes("255.255.255.255:4441"));
            assert.ok(sentTargets.includes("192.168.1.255:4441"));
            assert.strictEqual(wifiProbes.length, 2);
            assert.strictEqual(wifiProbes[0].mac, "A4C138001122", "stronger RSSI sorted first");
            assert.strictEqual(wifiProbes[0].rssi, -41);
            assert.strictEqual(wifiProbes[0].busy, true);
            assert.strictEqual(wifiProbes[1].host, "192.168.1.50");
        }
    );

    console.log("Near-DAP discovery and sidebar integration tests passed");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
