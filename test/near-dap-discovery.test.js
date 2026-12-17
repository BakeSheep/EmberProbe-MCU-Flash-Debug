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
const { ProbeInventoryService } = require("../src/services/probeInventoryService");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { SamplingConfiguration, detectScriptWorkspace } = require("../src/services/samplingConfiguration");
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
        let discovered = [formatNearDapDevice({ port: "COM17", localMac: "E2BB006329A6", linkState: "READY" })];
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
            const settings = new Map([
                ["backend", "openocd"],
                ["nearDap.mode", "sle"],
                ["nearDap.port", "COM17"]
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
            const { createOpenOcdBackend } = require("../src/backends/openocd");
            const registry = new BackendRegistry();
            registry.register(createOpenOcdBackend(provider, { vscode: vscodeMock }));
            registry.register(
                createNearDapBackend(provider, {
                    vscode: vscodeMock,
                    isSerialAvailable: () => true,
                    discoverProbes: async () => [nearDapDevice]
                })
            );
            provider._backendRegistry = registry;
            provider._backendRouter = new BackendRouter({
                registry,
                getConfig: () => vscodeMock.workspace.getConfiguration("emberprobe")
            });
            provider._samplingConfiguration = new SamplingConfiguration({ host: provider, vscode: vscodeMock });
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

            // Before selecting Near-DAP: contributed COM17 card appears alongside ST-Link while on OpenOCD.
            const before = await provider._connectedProbes.refresh();
            assert.ok(before.devices.some((d) => d.id === "near-dap:COM17" && d.selectable === true));
            assert.ok(before.devices.some((d) => d.id === stlink.id));

            // Clicking Near-DAP card delegates to nearDap.facets.discovery.selectProbe, switching backend -> "near-dap".
            const afterSelect = await provider._connectedProbes.select("near-dap:COM17");
            assert.strictEqual(settings.get("backend"), "near-dap");
            assert.strictEqual(settings.get("nearDap.port"), "COM17");
            assert.strictEqual(afterSelect.devices.find((d) => d.id === "near-dap:COM17")?.selected, true);
            assert.strictEqual(
                afterSelect.devices.some((d) => d.id === stlink.id),
                false
            );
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
                    return options.find((o) => o.value === "near-dap") || null;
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
                getConfig: () => fixture.vscode.workspace.getConfiguration("emberprobe")
            });
            host._backendRegistry = registry;
            host._backendRouter = router;
            const controller = new SamplingConfiguration({ host, vscode: fixture.vscode });

            assert.strictEqual(await controller.selectBackend(), true);
            assert.strictEqual(quickPickCalls[0].length, 3);
            assert.strictEqual(fixture.settings.get("backend"), "near-dap");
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
                        return [formatNearDapDevice({ port: "COM17", localMac: "E2BB006329A6" })];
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
        "Near-DAP detectConnectedHardware probes USB serial and LAN Wi-Fi with TTL cache and respects busy state",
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

            // Within Wi-Fi cache TTL, Wi-Fi broadcast is not repeated
            await clock.advance(5000);
            assert.strictEqual(await backend.facets.discovery.detectConnectedHardware({ timeoutMs: 400 }), false);
            assert.strictEqual(serialCalls, 2);
            assert.strictEqual(wifiCalls, 1);

            // After TTL expires, LAN Wi-Fi discovery detects a board
            await clock.advance(6000);
            wifiBoards = [{ endpoint: "192.168.1.55:4441", address: "192.168.1.55", mac: "AA1122334455", rssi: -52 }];
            assert.strictEqual(await backend.facets.discovery.detectConnectedHardware({ timeoutMs: 400 }), true);
            assert.strictEqual(wifiCalls, 2);

            // Busy probe skips active probing and reuses cached telemetry
            busy = true;
            assert.strictEqual(await backend.facets.discovery.detectConnectedHardware({ timeoutMs: 400 }), true);
            assert.strictEqual(serialCalls, 3);
            assert.strictEqual(wifiCalls, 2);

            // USB serial board detected on fresh probe
            busy = false;
            wifiBoards = [];
            await clock.advance(11000);
            serialBoards = [{ port: "COM17", localMac: "E2BB006329A6" }];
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
        "probeNearDapPort retries AT+E5ROLE? on Linux tty ports while WS63 finishes CH340 open-reset boot",
        async () => {
            let now = 1000;
            const clock = { now: () => now, monotonicMs: () => now };
            let baud = 2000000;
            let roleQueries = 0;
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
                    if (text.includes("AT+E5ROLE?")) {
                        roleQueries++;
                        if (roleQueries === 1) {
                            rxLines.push("boot.", "E528H Near-DAP unified ready: SWDIO RX1, SWCLK IO12, pkt=1024");
                        } else {
                            rxLines.push("+E5ROLE:AUTO,TARGET,INIT,E2BB006329A6,000000000000", "OK");
                        }
                    } else if (text.includes("AT+E5PEER?")) {
                        rxLines.push("+E5PEER:E2826BF1714E", "OK");
                    } else if (text.includes("AT+E5VER?")) {
                        rxLines.push("+E5VER:0.3.0,2,1024,48,NONE,0,03FF,OFF,0,50c7c49", "OK");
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
            assert.strictEqual(roleQueries, 2, "retried AT+E5ROLE? after initial ROM boot lines");
            assert.strictEqual(res.localMac, "E2BB006329A6");
            assert.strictEqual(res.peerPinned, true);
            assert.strictEqual(res.pinnedMac, "E2826BF1714E");
            assert.strictEqual(res.fwVersion, "0.3.0");
            assert.strictEqual(res.gitSha, "50c7c49");
            assert.strictEqual(closed, true);
        }
    );

    console.log("Near-DAP discovery and sidebar integration tests passed");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
