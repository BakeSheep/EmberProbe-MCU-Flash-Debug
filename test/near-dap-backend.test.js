"use strict";

const assert = require("assert");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const fs = require("fs/promises");
const net = require("net");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");
const { scenario } = require("./helpers/scenario");
const { waitFor } = require("./helpers/wait");
const { minimalElf } = require("./helpers/elf-fixture");
const { runBackendContractSuite } = require("./helpers/backend-contract-suite");
const { createDefaultBackendRegistry, BackendRegistry, BackendRouter } = require("../src/backends");
const { createNearDapBackend } = require("../src/backends/nearDap");
const { CmsisDapTcpBridge } = require("../src/hardware/cmsisDapTcpBridge");
const {
    NEAR_DAP_FLASH_SLE_INTERVAL,
    NEAR_DAP_FLASH_SPEED_KHZ,
    NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS,
    flashSleIntervalFor,
    tcpMinTimeoutMsFor,
    withNearDapFlashEndpoint,
    openNearDapOpenOcdEndpoint
} = require("../src/nearDapFlash");
const { TCP_REQ_TYPE, TCP_RSP_TYPE, TCP_SIGNATURE, encodeTcpDapPacket } = require("../src/nearDapProtocol");
const { LiveWatchController } = require("../src/services/liveWatchController");
const { SamplingCoordinator } = require("../src/services/samplingCoordinator");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { AgentFlashService } = require("../src/services/agentFlashService");
const { ChipInfoService } = require("../src/services/chipInfoService");
const { RttController } = require("../src/services/rttController");
const { runDownload } = require("../src/services/flashCommand");
const { runOpenOcdOnce } = require("../src/services/openocdExec");
const { CACHE_KEYS } = require("../src/cacheKeys");
const { readChipInfo, readFaultInfo } = require("../src/hardware/cortexMCore");
const samplingSpeedControl = require("../src/webview/liveWatch/samplingSpeedControl");

function createStubVscode(configMap = {}) {
    return {
        ConfigurationTarget: { Workspace: 2 },
        Uri: { file: (fsPath) => ({ fsPath }) },
        workspace: {
            workspaceFolders: [{ uri: { fsPath: "/workspace" } }],
            findFiles: async () => [],
            getConfiguration: () => ({
                get: (key, fallback) => (Object.hasOwn(configMap, key) ? configMap[key] : fallback),
                update: async (key, value) => {
                    configMap[key] = value;
                }
            })
        },
        window: {
            showQuickPick: async () => null,
            showInputBox: async () => undefined,
            showInformationMessage: () => {},
            showWarningMessage: () => {}
        }
    };
}

function createStubHost(overrides = {}) {
    const store = new Map([
        [CACHE_KEYS.debugger, "cmsis-dap.cfg"],
        [CACHE_KEYS.mcuCore, "stm32h7x.cfg"]
    ]);
    return {
        _context: {
            workspaceState: {
                get: (k) => store.get(k),
                update: async (k, v) => store.set(k, v)
            }
        },
        _openOcdStatusService: { status: { state: "ready" } },
        _probeConnectionService: {
            prepare: async () => ({ transport: "swd" }),
            resolveProbe: async () => "cmsis-dap.cfg",
            recordSuccess: async () => {},
            settingsChanged: () => false
        },
        _resolveOpenOcdPath: async () => "/usr/bin/openocd",
        _resolveTclPort: async () => 6666,
        _commandContext: () => ({ cwd: "/workspace", folder: { uri: { fsPath: "/workspace" } } }),
        _t: (key) => key,
        _assertConnectionEditable() {},
        _handleOpenOcdAction: async (action) => ({ handled: action }),
        _availableOpenOcdScripts: async () => ({ targets: ["stm32h7x.cfg"], interfaces: ["cmsis-dap.cfg"] }),
        _cubemxConfiguration: { projectChoices: async () => ({ iocPath: "", projects: [] }) },
        ...overrides
    };
}

function sendTcpDap(socket, req) {
    return new Promise((resolve, reject) => {
        let rx = Buffer.alloc(0);
        const onData = (chunk) => {
            rx = Buffer.concat([rx, chunk]);
            if (rx.length >= 8) {
                const sig = rx.readUInt32LE(0);
                const len = rx.readUInt16LE(4);
                const type = rx[6];
                if (rx.length >= 8 + len) {
                    socket.off("data", onData);
                    socket.off("error", onErr);
                    resolve({ sig, type, payload: rx.subarray(8, 8 + len) });
                }
            }
        };
        const onErr = (err) => {
            socket.off("data", onData);
            reject(err);
        };
        socket.on("data", onData);
        socket.once("error", onErr);
        socket.write(encodeTcpDapPacket(req, TCP_REQ_TYPE));
    });
}

(async () => {
    await scenario("TCP pipeline requires an offer and matching echo for each connection", async () => {
        let pings = 0;
        const bridge = new CmsisDapTcpBridge({
            negotiatedLimit: 4,
            async pipelineReady() {
                pings++;
                if (pings === 4) throw new Error("PING timeout");
                return pings !== 1;
            },
            transport: {
                packetSize: 1024,
                packetCount: 6,
                async dapExchange(req) {
                    if (req[0] === 3) return Buffer.from([3, 0]);
                    assert.strictEqual(req.length, 2);
                    return req[1] === 255 ? Buffer.from([0, 2, 0, 4]) : Buffer.from([0, 1, 6]);
                }
            }
        });
        const tag = Buffer.from([0x44, 0x41, 0x50, 0x50, 1]);
        const port = await bridge.start();
        try {
            for (const [ready, legacy] of [
                [false, false],
                [true, false],
                [true, true],
                [false, false]
            ]) {
                const sock = net.createConnection({ host: "127.0.0.1", port });
                try {
                    const count = Buffer.from([0, 254]);
                    const echo = Buffer.concat([count, tag]);
                    assert.strictEqual((await sendTcpDap(sock, echo)).payload[2], 1);
                    const size = await sendTcpDap(sock, Buffer.from([0, 255]));
                    assert.deepStrictEqual(size.payload.subarray(4), ready ? tag : Buffer.alloc(0));
                    await sendTcpDap(sock, Buffer.from([0, 240]));
                    const limit = ready && !legacy ? 4 : 1;
                    assert.strictEqual((await sendTcpDap(sock, legacy ? count : echo)).payload[2], limit);
                    assert.strictEqual((await sendTcpDap(sock, echo)).payload[2], limit);
                    await sendTcpDap(sock, Buffer.from([0, 255]));
                } finally {
                    sock.destroy();
                    await waitFor(() => bridge._isIdle());
                }
            }
            assert.strictEqual(pings, 4);
        } finally {
            await bridge.stop();
        }
    });

    await runBackendContractSuite(
        "near-dap",
        (host, modules) => createNearDapBackend(host, { ...modules, isSerialAvailable: () => true }),
        {
            host: createStubHost(),
            modules: {
                vscode: createStubVscode({
                    backend: "near-dap",
                    "nearDap.port": "COM17",
                    "nearDap.mode": "sle"
                })
            },
            sampleEndpoints: [{ transportKind: "serial", path: "COM17", baudRate: 2000000, discoverySource: "serial" }],
            sampleConnection: { mode: "sle", port: "COM17", target: "stm32h7x.cfg" },
            invalidSettings: [
                { settings: { "nearDap.mode": "bluetooth" }, code: "INVALID_CONFIG_VALUE" },
                { settings: { "nearDap.port": "\\\\.\\PhysicalDrive0" }, code: "INVALID_CONFIG_VALUE" },
                { settings: { "nearDap.peer": "NOT_A_MAC" }, code: "NEARDAP_PEER_INVALID" },
                { settings: { "nearDap.wifiHost": "not a valid host" }, code: "NEARDAP_WIFI_HOST_INVALID" },
                { settings: { "nearDap.baudrate": 9600 }, code: "INVALID_CONFIG_VALUE" },
                { settings: { "nearDap.sleInterval": 1 }, code: "INVALID_CONFIG_VALUE" },
                { settings: { "nearDap.unlimitedFrequencyHz": 0 }, code: "INVALID_CONFIG_VALUE" },
                { settings: { "nearDap.memoryAp": 300 }, code: "INVALID_CONFIG_VALUE" }
            ],
            workerFactoryId: "near-dap",
            createMockWorkerSession: (_options, handlers) => ({
                capabilities: { batchedFrames: true, drainOnStop: true, rtt: false, write: true },
                limits: { maxFrequencyHz: 100000, maxClockKhz: 20000 },
                start: async () => {
                    handlers.onSampleFrames([{ t: 100, samples: [{ name: "x", bytes: Buffer.from([1, 0, 0, 0]) }] }], {
                        graphNames: ["x"],
                        sidebarNames: []
                    });
                    return true;
                },
                setSamplingPlan: () => {},
                setIntervalMs: () => {},
                setSamplingEnabled: () => {},
                stop: async () => true,
                stats: () => ({ backend: "near-dap", actualHz: 10000 })
            })
        }
    );

    await scenario(
        "Near-DAP is workspace-selected, isolates OpenOCD/probe-rs, and reports blocked setup actions cleanly",
        async () => {
            const cfg = { backend: "openocd", "nearDap.port": "", "nearDap.mode": "sle" };
            const vscode = createStubVscode(cfg);
            const host = createStubHost();
            const registry = createDefaultBackendRegistry(host, {
                vscode,
                discoverProbes: async () => [],
                discoverWifiProbes: async () => []
            });
            assert.ok(registry.has("near-dap"));
            assert.strictEqual(registry.get("near-dap").activationMode, "workspace-selected");
            assert.strictEqual(registry.get("near-dap").hideDebuggerRow, true);
            assert.strictEqual(registry.allCommands().length, 3);
            assert.ok(registry.getCommand("mcu-vscode.nearDapConfigure"));
            assert.strictEqual(registry.getCommand("mcu-vscode.nearDapStopWifi"), null);

            const router = new BackendRouter({
                registry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });

            // OpenOCD remains untouched when backend === "openocd" even if nearDap.port is set.
            cfg["nearDap.port"] = "COM17";
            assert.strictEqual(router.activeBackend().id, "openocd");
            assert.strictEqual(router.resolveSamplingBackend({}, []).backend.id, "openocd");
            assert.strictEqual(router.samplingLimits().maxFrequencyHz, 100000);

            // Switch to near-dap with empty port -> capabilities blocked in config area with quickConfig action,
            // while targetScan remains available so the user can scan boards.
            cfg.backend = "near-dap";
            cfg["nearDap.port"] = "";
            const blocked = router.status();
            assert.strictEqual(blocked.backend, "near-dap");
            assert.strictEqual(blocked.hideDebuggerRow, true);
            assert.strictEqual(blocked.capabilities.sampling.state, "blocked");
            assert.strictEqual(blocked.capabilities.sampling.reason, "backend.nearDapPortRequired");
            assert.strictEqual(blocked.capabilities.sampling.area, "config");
            assert.deepStrictEqual(blocked.capabilities.sampling.action, {
                labelKey: "neardap.quickConfig",
                command: "mcu-vscode.nearDapConfigure"
            });
            assert.strictEqual(blocked.capabilities.targetScan.state, "available");
            assert.strictEqual(blocked.capabilities.autoDetect.state, "available");
            assert.strictEqual(blocked.capabilities.dataBreakpoints.state, "unsupported");
            assert.strictEqual(blocked.capabilities.dataBreakpoints.reason, "backend.nearDapUnsupported");
            assert.strictEqual(blocked.capabilities.dataBreakpoints.action, "switchToOpenOcd");
            assert.strictEqual(blocked.capabilities.dataBreakpoints.area, undefined);
            assert.strictEqual(router.hasConfigCommand("mcu-vscode.nearDapConfigure"), false);
            assert.ok(router.getCommand("mcu-vscode.nearDapConfigure"));
            assert.strictEqual(await router.handleCommand("mcu-vscode.nearDapConfigure"), null);

            // Configure COM17 -> Near-DAP activates 100 kHz limits, bridged debug/flash/rtt, and XR-DAP never hijacks it.
            // Connection setup lives in Connected Probes cards rather than a duplicate configFields row.
            cfg["nearDap.port"] = "COM17";
            cfg["nearDap.baudrate"] = 2000000;
            const ready = router.status();
            assert.strictEqual(ready.configFields.length, 1);
            assert.strictEqual(ready.configFields[0].id, "mcu");
            if (process.platform === "win32" || process.platform === "linux") {
                const resolved = router.resolveSamplingBackend({}, [{ name: "v", address: 0x20000000, size: 4 }]);
                assert.strictEqual(resolved.backend.id, "near-dap");
                assert.strictEqual(resolved.isOverlay, false);
                assert.strictEqual(router.samplingLimits().maxFrequencyHz, 100000);
                assert.strictEqual(router.requireOperation("debug").backend.id, "near-dap");
                assert.strictEqual(router.requireOperation("attachDebug").backend.id, "near-dap");
                assert.strictEqual(router.requireOperation("rtt").backend.id, "near-dap");
                assert.strictEqual(router.requireOperation("flash").backend.id, "near-dap");
                assert.strictEqual(router.requireOperation("chipInfo").backend.id, "near-dap");
                assert.strictEqual(router.requireOperation("faultRead").backend.id, "near-dap");
                const endpoints = await router.discoverEndpoints();
                assert.strictEqual(endpoints.length, 1);
                assert.strictEqual(endpoints[0].endpoint, "serial:COM17");
                assert.strictEqual(endpoints[0].baudRate, 2000000);
            }

            // Health delegation matches OpenOCD environment channel.
            assert.strictEqual(router.healthStatus("near-dap").state, "ready");
            assert.deepStrictEqual(await router.handleHealthAction("near-dap", "check"), { handled: "check" });
            host._openOcdStatusService.status = { state: "missing" };
            assert.strictEqual(router.healthStatus("near-dap").actions.length, 2);
        }
    );

    await scenario(
        "LiveWatchController batches Near-DAP frames, augments generic telemetry, and updates speed control UI",
        async () => {
            const cfg = { backend: "near-dap", "nearDap.port": "COM17", "nearDap.mode": "sle" };
            const vscode = createStubVscode(cfg);
            const archiveRows = [];
            const historyBatches = [];
            let sessionHandlers = null;
            const fakeSession = {
                options: { backendId: "near-dap", backend: "near-dap", port: "COM17" },
                capabilities: { batchedFrames: true, drainOnStop: true, write: true, rtt: false },
                setSamplingPlan: () => {},
                setIntervalMs: () => {},
                setSamplingEnabled: () => {},
                setDeliveryHold: () => {},
                stats: () => ({
                    backend: "near-dap",
                    canWrite: true,
                    actualHz: 10000,
                    bytesPerSecond: 160000,
                    adapterSpeedKhz: 8000,
                    nearDapLink: { mode: "sle", rssi: -38 }
                }),
                start: async () => {
                    sessionHandlers.onConnectionConfirmed?.();
                    sessionHandlers.onSampleFrames(
                        [
                            {
                                t: 1000.0,
                                samples: [{ name: "x", bytes: Buffer.from([1, 0, 0, 0]), graph: true, sidebar: true }]
                            },
                            {
                                t: 1000.1,
                                samples: [{ name: "x", bytes: Buffer.from([2, 0, 0, 0]), graph: true, sidebar: false }]
                            },
                            {
                                t: 1000.2,
                                samples: [{ name: "x", bytes: Buffer.from([3, 0, 0, 0]), graph: true, sidebar: false }]
                            }
                        ],
                        { graphNames: ["x"], sidebarNames: ["x"] }
                    );
                },
                stop: async () => true
            };

            const host = createStubHost({
                _probeCoordinator: new ProbeCoordinator(),
                _samplingCoordinator: new SamplingCoordinator(),
                _debugBridge: { hasSession: false, hasAnySession: false, setIntent() {}, status: () => ({}) },
                _agentOps: { readRunning: false },
                debugLaunch: { managedServer: null, liveSession: () => null },
                _livePanels: new Map([
                    [
                        1,
                        {
                            ready: true,
                            watchKey: CACHE_KEYS.watchList,
                            latestSamples: new Map(),
                            historySignature: "sig",
                            post() {}
                        }
                    ]
                ]),
                _chartHistory: { options: { maxBytes: 512 * 1024 * 1024 }, request: async () => ({}) },
                _historyFeed: {
                    resetWarnings() {},
                    configure() {},
                    queueAppend: (_e, batch) => historyBatches.push(batch),
                    flushPending: async () => {}
                },
                _samplingArchive: {
                    append() {},
                    appendFrames: (rows) => archiveRows.push(...rows)
                },
                _samplingArchiveBudget: () => null,
                _debugSamplingScope: () => "scope",
                _liveWatchService: {
                    decodeConsumerSamples: (samples, t) => ({
                        scalarSamples: samples.map((s) => ({ name: s.name, value: s.bytes.readUInt32LE(0), t })),
                        compositeSamples: []
                    }),
                    decodeHistorySamples: (_raw, _t, _items, scalars) => scalars
                },
                _scalarWatchList: () => [{ name: "x", address: 0x20000000, size: 4, type: "uint32_t" }],
                _runtimeExpansions: () => ({}),
                readElfSymbols: () => ({ elf: { sha256: "abc" }, symbols: [], memory: { sections: [] } }),
                _postConsumerStatuses() {},
                _postProbeOperationStatus() {},
                _postLive() {}
            });

            const nearDap = createNearDapBackend(host, { vscode, isSerialAvailable: () => true });
            nearDap.facets.sampling.createSession = (_opts, handlers) => {
                sessionHandlers = handlers;
                return fakeSession;
            };
            const customRegistry = new BackendRegistry();
            customRegistry.register(createDefaultBackendRegistry(host, { vscode }).get("openocd"));
            customRegistry.register(nearDap);

            host._backendRouter = new BackendRouter({
                registry: customRegistry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });
            const controller = (host._sampling = new LiveWatchController(host, { vscode }));
            await controller.start(undefined, 0.1, "graph", false);
            assert.strictEqual(archiveRows.length, 3);
            assert.strictEqual(historyBatches.length, 1);
            assert.strictEqual(historyBatches[0].length, 3);
            const st = controller.status();
            assert.strictEqual(st.backend, "near-dap");
            assert.strictEqual(st.activeBackend.label, "Near-DAP");
            assert.ok(st.telemetryMetrics.some((m) => m.id === "neardap-rssi" && m.value === "-38 dBm"));

            const fakeDoc = { getElementById: () => null };
            const ctrl = samplingSpeedControl.create({ document: fakeDoc, post() {}, t: (k) => k });
            ctrl.receiveStatus(st);
            assert.strictEqual(ctrl.formatRateText(10000, 160000, true), "Near-DAP | 160.0kb/s | 10000.0Hz");
            assert.strictEqual(ctrl.formatRateText(15500, 248000, true), "Near-DAP | 248.0kb/s | 15.5kHz");
            const title = samplingSpeedControl.rateTitle(st, 10000, "");
            assert.ok(title.includes("Backend: Near-DAP"));
            assert.ok(title.includes("-38 dBm"));
            await controller.stop();
        }
    );

    await scenario(
        "NearDapTcpBridge serves OpenOCD CMSIS-DAP TCP framing, clamps PacketCount to 1, forwards TransferAbort without reply, and disconnects cleanly",
        async () => {
            const seen = [];
            let abortCalls = 0;
            const bridge = new CmsisDapTcpBridge({
                transport: {
                    packetSize: 512,
                    async transferAbort() {
                        abortCalls++;
                    },
                    async dapExchange(req) {
                        seen.push(req[0]);
                        if (req[0] === 0x00 && req[1] === 0xfe) return Buffer.from([0x00, 0x01, 0x06]);
                        if (req[0] === 0x03) return Buffer.from([0x03, 0x00]);
                        return Buffer.from([req[0], 0x00]);
                    }
                }
            });
            const port = await bridge.start();
            assert.ok(port > 0);
            try {
                const client = await new Promise((resolve, reject) => {
                    const sock = net.createConnection({ host: "127.0.0.1", port }, () => resolve(sock));
                    sock.once("error", reject);
                });
                const rsp = await sendTcpDap(client, Buffer.from([0x00, 0xfe]));
                assert.strictEqual(rsp.sig, TCP_SIGNATURE);
                assert.strictEqual(rsp.type, TCP_RSP_TYPE);
                assert.deepStrictEqual(rsp.payload, Buffer.from([0x00, 0x01, 0x01]));
                client.write(encodeTcpDapPacket(Buffer.from([0x07]), TCP_REQ_TYPE));
                const nextRsp = await sendTcpDap(client, Buffer.from([0x00, 0xff]));
                assert.strictEqual(abortCalls, 1);
                assert.deepStrictEqual(nextRsp.payload, Buffer.from([0x00, 0x00]));
                client.destroy();
                await new Promise((r) => setTimeout(r, 30));
                assert.strictEqual(seen.filter((cmd) => cmd === 0x03).length, 1, "disconnect sent once on close");
            } finally {
                await bridge.stop();
            }
        }
    );

    await scenario(
        "Near-DAP bridged OpenOCD flash routes boosted Flash across SLE, Wired, and Wi-Fi modes with clean teardown",
        async () => {
            const cfg = {
                backend: "near-dap",
                "nearDap.port": "COM17",
                "nearDap.mode": "sle",
                "nearDap.sleInterval": 32,
                "nearDap.baudrate": 2000000,
                adapterSpeedKhz: 0
            };
            const vscode = createStubVscode(cfg);
            const flashCalls = [];
            const transportOptsSeen = [];
            let openCount = 0;
            let closeCount = 0;
            let bridgeStopCount = 0;
            let recordedFirmware = null;

            const host = createStubHost({
                _probeCoordinator: new ProbeCoordinator(),
                _sampling: { running: false, session: null, intent: false, starting: false },
                _debugBridge: { hasAnySession: false },
                debugLaunch: { starting: false, liveSession: () => null },
                _agentOps: { readRunning: false },
                _chipInfoRunning: false,
                _notices: { notify() {}, clear() {} },
                _elfView: { refreshBindings: async () => {} },
                _firmwareRecord: { record: (entry) => (recordedFirmware = entry) },
                _flashService: {
                    download: async (_vscode, opts, onProgress) => {
                        flashCalls.push(opts);
                        onProgress?.({
                            stage: "adapter",
                            level: "info",
                            key: "run.flashClock",
                            params: { clock: "8000 kHz" }
                        });
                        opts.onDownloaded?.({ elf: opts.elf, sha256: "deadbeef" });
                        return { code: 0, flashClock: "8000 kHz", speedFallback: false };
                    }
                }
            });
            await host._context.workspaceState.update(CACHE_KEYS.elfPath, "build/app.elf");

            const nearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                transportFactory: (opts) => {
                    transportOptsSeen.push(opts);
                    return {
                        packetSize: 512,
                        open: async () => {
                            openCount++;
                            return { localMac: "E2BB006329A6", connInterval: opts.sleInterval };
                        },
                        dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                        close: async () => {
                            closeCount++;
                        }
                    };
                },
                bridgeFactory: ({ transport }) => {
                    const real = new CmsisDapTcpBridge({ transport });
                    const origStop = real.stop.bind(real);
                    real.stop = async () => {
                        bridgeStopCount++;
                        return origStop();
                    };
                    return real;
                }
            });
            const registry = new BackendRegistry();
            registry.register(createDefaultBackendRegistry(host, { vscode }).get("openocd"));
            registry.register(nearDap);
            host._backendRouter = new BackendRouter({
                registry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });

            assert.strictEqual(NEAR_DAP_FLASH_SLE_INTERVAL, 0x20);
            assert.strictEqual(flashSleIntervalFor({ mode: "sle" }), 0x20);
            assert.strictEqual(flashSleIntervalFor({ mode: "sle", sleInterval: 0x0c }), 0x20);
            assert.strictEqual(flashSleIntervalFor({ mode: "sle", sleInterval: 0x30 }), 0x30);
            assert.strictEqual(flashSleIntervalFor({ mode: "sle", sleInterval: 0x1000 }), 0x0c80);
            assert.strictEqual(flashSleIntervalFor({ mode: "wired", sleInterval: 0x20 }), 0);
            assert.strictEqual(flashSleIntervalFor({ mode: "wifi", sleInterval: 0x20 }), 0);

            assert.strictEqual(tcpMinTimeoutMsFor("sle", "win32"), NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS);
            assert.strictEqual(tcpMinTimeoutMsFor("wired", "win32"), NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS);
            assert.strictEqual(tcpMinTimeoutMsFor("wifi", "win32"), NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS);
            assert.strictEqual(tcpMinTimeoutMsFor("sle", "linux"), 400);
            assert.strictEqual(tcpMinTimeoutMsFor("wired", "linux"), 250);
            assert.strictEqual(tcpMinTimeoutMsFor("wifi", "linux"), 500);

            // 1. SLE mode via sidebar runDownload
            assert.strictEqual(host._backendRouter.requireOperation("flash").backend.id, "near-dap");
            assert.strictEqual(await runDownload(host, vscode), true);
            assert.strictEqual(flashCalls.length, 1);
            assert.strictEqual(transportOptsSeen[0].wireless, true);
            assert.strictEqual(transportOptsSeen[0].profile, "flash");
            assert.strictEqual(flashCalls[0].probe, "cmsis-dap-tcp.cfg");
            assert.strictEqual(flashCalls[0].transport, "swd");
            assert.strictEqual(flashCalls[0].resetConfig, "none");
            assert.strictEqual(flashCalls[0].backendKind, "tcp");
            assert.strictEqual(flashCalls[0].allowFlashSpeedBoost, true);
            assert.strictEqual(flashCalls[0].flashSpeedKhz, NEAR_DAP_FLASH_SPEED_KHZ);
            assert.strictEqual(flashCalls[0].allowHighRtt, true);
            assert.strictEqual(flashCalls[0].skipWorkAreaBackup, true);
            assert.strictEqual(flashCalls[0].cmsisDapTcp.host, "127.0.0.1");
            assert.ok(flashCalls[0].cmsisDapTcp.port > 0);
            assert.strictEqual(flashCalls[0].cmsisDapTcp.minTimeoutMs, tcpMinTimeoutMsFor("sle"));
            assert.strictEqual(flashCalls[0].probeDisplay, "Near-DAP (SLE COM17)");
            assert.strictEqual(openCount, 1);
            assert.strictEqual(closeCount, 1);
            assert.strictEqual(bridgeStopCount, 1);
            assert.strictEqual(recordedFirmware?.sha256, "deadbeef");

            // 2. Wired mode with explicit adapterSpeedKhz override
            cfg["nearDap.mode"] = "wired";
            cfg.adapterSpeedKhz = 2000;
            assert.strictEqual(await runDownload(host, vscode), true);
            assert.strictEqual(transportOptsSeen[1].wireless, false);
            assert.strictEqual(transportOptsSeen[1].profile, "default");
            assert.strictEqual(flashCalls[1].cmsisDapTcp.minTimeoutMs, tcpMinTimeoutMsFor("wired"));
            assert.strictEqual(flashCalls[1].adapterSpeedKhz, 2000);
            assert.strictEqual(flashCalls[1].probeDisplay, "Near-DAP (Wired COM17)");
            assert.strictEqual(openCount, 2);
            assert.strictEqual(closeCount, 2);
            assert.strictEqual(bridgeStopCount, 2);

            // 3. Wi-Fi mode connects directly without opening serial transport or local bridge
            cfg["nearDap.mode"] = "wifi";
            cfg["nearDap.wifiHost"] = "192.168.1.50:4441";
            cfg.adapterSpeedKhz = 0;
            assert.strictEqual(await runDownload(host, vscode), true);
            assert.strictEqual(openCount, 2, "Wi-Fi flash must not open serial transport");
            assert.strictEqual(bridgeStopCount, 2, "Wi-Fi flash must not open local bridge");
            assert.deepStrictEqual(flashCalls[2].cmsisDapTcp, {
                host: "192.168.1.50",
                port: 4441,
                minTimeoutMs: tcpMinTimeoutMsFor("wifi")
            });
            assert.strictEqual(flashCalls[2].probeDisplay, "Near-DAP (Wi-Fi 192.168.1.50:4441)");
        }
    );

    await scenario(
        "Sidebar download pauses active Near-DAP sampling, preserves intent to restart on success, and clears intent on failure",
        async () => {
            const cfg = { backend: "near-dap", "nearDap.port": "COM17", "nearDap.mode": "sle" };
            const vscode = createStubVscode(cfg);
            const coordinator = new ProbeCoordinator();
            const order = [];
            const statuses = [];
            let failDownload = false;
            const liveLeaseRef = { lease: null };
            const sampling = {
                intent: true,
                intervalMs: 20,
                starting: false,
                session: { id: "s1" },
                get running() {
                    return coordinator.isActive("liveWatch");
                },
                async stop(opts) {
                    order.push(["stop", opts]);
                    if (!opts?.preserveIntent) sampling.intent = false;
                    sampling.session = null;
                    liveLeaseRef.lease?.release();
                    liveLeaseRef.lease = null;
                    return true;
                },
                async start(_items, intervalMs, consumer) {
                    order.push(["start", intervalMs, consumer, sampling.intent]);
                    if ((consumer === "refresh" || consumer === "restore") && !sampling.intent) return;
                    liveLeaseRef.lease = coordinator.acquire("liveStart").transition("liveWatch");
                    sampling.session = { id: "s2" };
                }
            };
            const host = createStubHost({
                _probeCoordinator: coordinator,
                _sampling: sampling,
                _samplingCoordinator: { setDebugIntent: () => order.push(["debugIntent", false]) },
                _postConsumerStatuses: (status) => statuses.push(status),
                _debugBridge: { hasAnySession: false },
                debugLaunch: { starting: false, liveSession: () => null },
                _agentOps: { readRunning: false },
                _chipInfoRunning: false,
                _notices: { notify() {}, clear() {} },
                _elfView: { refreshBindings: async () => order.push(["refresh"]) },
                _firmwareRecord: { record() {} },
                _flashService: {
                    download: async () => {
                        order.push(["download", coordinator.isActive("download")]);
                        if (failDownload) throw new Error("flash failed");
                        return { code: 0, flashClock: "8000 kHz", speedFallback: false };
                    }
                }
            });
            await host._context.workspaceState.update(CACHE_KEYS.elfPath, "build/app.elf");
            const nearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                transportFactory: () => ({
                    packetSize: 512,
                    open: async () => ({ localMac: "E2BB006329A6" }),
                    dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                    close: async () => {}
                }),
                bridgeFactory: ({ transport }) => new CmsisDapTcpBridge({ transport })
            });
            const registry = new BackendRegistry();
            registry.register(createDefaultBackendRegistry(host, { vscode }).get("openocd"));
            registry.register(nearDap);
            host._backendRouter = new BackendRouter({
                registry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });

            // 1. Success: pauses with preserveIntent, flashes, refreshes bindings, restarts sampling via "refresh".
            liveLeaseRef.lease = coordinator.acquire("liveStart").transition("liveWatch");
            assert.strictEqual(await runDownload(host, vscode), true);
            assert.deepStrictEqual(order, [
                ["stop", { preserveIntent: true }],
                ["download", true],
                ["refresh"],
                ["start", 20, "refresh", true]
            ]);
            assert.strictEqual(sampling.intent, true);
            assert.strictEqual(sampling.running, true);

            // 2. Failure: pauses, fails download, does not restart, and clears intent + posts sb.stopped.
            order.length = 0;
            statuses.length = 0;
            failDownload = true;
            await assert.rejects(runDownload(host, vscode), /flash failed/);
            assert.deepStrictEqual(order, [
                ["stop", { preserveIntent: true }],
                ["download", true],
                ["debugIntent", false]
            ]);
            assert.strictEqual(sampling.intent, false);
            assert.strictEqual(sampling.running, false);
            assert.strictEqual(statuses.at(-1)?.key, "sb.stopped");
        }
    );

    await scenario(
        "AgentFlashService authorizes one-time boosted Flash/verify over Near-DAP and rejects peer mismatch or port drift",
        async () => {
            const root = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-neardap-agent-flash-"));
            try {
                const elf = path.join(root, "fw.elf");
                const elfBytes = minimalElf();
                await fs.writeFile(elf, elfBytes);
                const elfSha256 = crypto.createHash("sha256").update(elfBytes).digest("hex");

                const cfg = {
                    backend: "near-dap",
                    "nearDap.port": "COM17",
                    "nearDap.mode": "sle",
                    "nearDap.peer": "E2826BF1714E",
                    "nearDap.sleInterval": 32
                };
                const vscode = createStubVscode(cfg);
                const host = createStubHost();
                let transportClosed = 0;
                let observedPeerMac = "E2826BF1714E";
                const nearDap = createNearDapBackend(host, {
                    vscode,
                    isSerialAvailable: () => true,
                    transportFactory: () => ({
                        packetSize: 512,
                        open: async () => ({ localMac: "E2BB006329A6", peerMac: observedPeerMac }),
                        dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                        close: async () => {
                            transportClosed++;
                        }
                    })
                });
                const registry = new BackendRegistry();
                registry.register(createDefaultBackendRegistry(host, { vscode }).get("openocd"));
                registry.register(nearDap);
                const router = new BackendRouter({
                    registry,
                    getConfig: () => vscode.workspace.getConfiguration("emberprobe")
                });

                const spawnedArgs = [];
                const service = new AgentFlashService({
                    getBackendRouter: () => router,
                    getConfig: () => ({ openocdPath: process.execPath, mcu: "stm32h7x.cfg", adapterSpeedKhz: 0 }),
                    coordinator: new ProbeCoordinator(),
                    authorization: new FlashAuthorization({ fullAccess: () => true }),
                    isDebugActive: () => false,
                    resolveLaunch: (executable) => ({
                        executable,
                        scriptsRoot: root,
                        cwd: root,
                        probePath: path.join(root, "interface", "cmsis-dap-tcp.cfg"),
                        targetPath: path.join(root, "target", "stm32h7x.cfg")
                    }),
                    check: async () => ({ compatible: true, version: "0.12.0" }),
                    run: (execOptions) =>
                        runOpenOcdOnce({
                            ...execOptions,
                            spawnImpl: (_file, args) => {
                                spawnedArgs.push(args);
                                const isVerify = args.some((a) => a.includes("EP_VERIFY OK"));
                                const child = new EventEmitter();
                                child.stdout = new PassThrough();
                                child.stderr = new PassThrough();
                                child.kill = () => {};
                                setImmediate(() => {
                                    child.stderr.end(
                                        isVerify
                                            ? "EP_VERIFY OK\n"
                                            : "EP_FLASH_STAGE=program_boost\nEP_FLASH_SPEED=8000\n** Verified OK **\n"
                                    );
                                    child.stdout.end();
                                    setTimeout(() => child.emit("close", 0), 5);
                                });
                                return child;
                            }
                        })
                });

                // 1. One-time confirmation even under fullAccess
                const auth = await service.authorize({ elf, elfSha256 });
                assert.strictEqual(auth.authorized, false);
                assert.strictEqual(auth.confirmationRequired, true);
                assert.deepStrictEqual(auth.choices, ["once", "deny"]);

                const res = await service.execute({ elf, elfSha256, confirmationId: auth.confirmationId });
                assert.strictEqual(res.verified, true);
                assert.strictEqual(res.programming.flashClockKhz, 8000);
                assert.ok(spawnedArgs[0].includes("cmsis-dap tcp host 127.0.0.1"));
                assert.ok(spawnedArgs[0].includes("reset_config none"));
                assert.ok(
                    !spawnedArgs[0].some((a) => a.includes("-work-area-backup 1")),
                    "Bridged Near-DAP flash skips redundant work-area SRAM backup/restore"
                );
                assert.ok(
                    spawnedArgs[0].some(
                        (a) =>
                            a.includes("set ::_ep_flash_khz 8000;") &&
                            a.includes("_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid 1")
                    )
                );
                assert.strictEqual(transportClosed, 1);

                // 2. Flash verification over Near-DAP
                const verifyAuth = await service.authorize({ elf, elfSha256, operation: "flash.verify" });
                assert.strictEqual(verifyAuth.confirmationRequired, true);
                const verifyRes = await service.execute(
                    { elf, elfSha256, confirmationId: verifyAuth.confirmationId },
                    true
                );
                assert.strictEqual(verifyRes.verified, true);
                assert.ok(spawnedArgs[1].some((a) => a.includes("-work-area-size 0")));
                assert.strictEqual(transportClosed, 2);

                // 3. Peer mismatch observed at bridge open is rejected with FLASH_CONFIRMATION_INVALID
                const mismatchAuth = await service.authorize({ elf, elfSha256 });
                observedPeerMac = "AABBCCDDEEFF";
                await assert.rejects(service.execute({ elf, elfSha256, confirmationId: mismatchAuth.confirmationId }), {
                    code: "FLASH_CONFIRMATION_INVALID"
                });
                observedPeerMac = "E2826BF1714E";

                // 4. Changing Near-DAP port after confirmation rejects execution
                const staleAuth = await service.authorize({ elf, elfSha256 });
                cfg["nearDap.port"] = "COM18";
                await assert.rejects(service.execute({ elf, elfSha256, confirmationId: staleAuth.confirmationId }), {
                    code: "FLASH_CONFIRMATION_INVALID"
                });
            } finally {
                await fs.rm(root, { recursive: true, force: true });
            }
        }
    );

    await scenario(
        "Near-DAP ChipInfo read + control match deterministic connection identity and Fault reads directly over SWD",
        async () => {
            const cfg = { backend: "near-dap", "nearDap.port": "COM17", "nearDap.mode": "sle" };
            const vscode = createStubVscode(cfg);
            const calls = [];
            class FakeDirectSession {
                constructor(opts) {
                    this.options = opts;
                }
                async start() {
                    calls.push(`start:${this.options.port}`);
                }
                async readChipInfo() {
                    calls.push("readChipInfo");
                    return { mcu: "STM32H750", cpuid: "0x411fc271", flashKb: 128 };
                }
                async controlTarget(action) {
                    calls.push(`control:${action}`);
                    return { action, state: "halted" };
                }
                async readFaultInfo() {
                    calls.push("readFaultInfo");
                    return { cfsr: 0, hfsr: 0 };
                }
                async stop() {
                    calls.push("stop");
                    return true;
                }
            }
            const host = createStubHost({
                _faultService: {
                    read: async (_opts, _fn, reader) => ({ fault: await reader() })
                }
            });
            const nearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                SessionClass: FakeDirectSession
            });
            const registry = new BackendRegistry();
            registry.register(nearDap);
            const router = new BackendRouter({
                registry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });

            const chipService = new ChipInfoService({
                vscode,
                context: host._context,
                cacheKeys: CACHE_KEYS,
                coordinator: new ProbeCoordinator(),
                t: (k) => k,
                isDebugActive: () => false,
                commandContext: () => ({ cwd: "/workspace" }),
                getBackendRouter: () => router,
                onPost: () => {},
                onDiagnostics: () => {}
            });
            const info = await chipService.read({ silent: true });
            assert.strictEqual(info.mcu, "STM32H750");
            const ctrlResult = await chipService.control("pause", true);
            assert.strictEqual(ctrlResult.mcu, "STM32H750");

            // Changing serial port invalidates cached chip info identity for control
            cfg["nearDap.port"] = "COM18";
            await assert.rejects(chipService.control("continue", true), { code: "CHIP_INFO_STALE" });

            // Fault facet reads directly over SWD
            const fault = await nearDap.facets.fault.read({}, () => []);
            assert.deepStrictEqual(fault, { fault: { cfsr: 0, hfsr: 0 } });
            assert.ok(calls.includes("readChipInfo"));
            assert.ok(calls.includes("control:pause"));
            assert.ok(calls.includes("readFaultInfo"));
        }
    );

    await scenario(
        "Near-DAP bridged Debug and RTT keep serialPort separate from Tcl port, pass allowHighRtt, and stop incompatible Near-DAP sampling for RTT",
        async () => {
            const cfg = { backend: "near-dap", "nearDap.port": "COM17", "nearDap.mode": "sle" };
            const vscode = createStubVscode(cfg);
            const host = createStubHost();
            host._resolveOpenOcdPath = async () => "/usr/bin/openocd";
            host._resolveTclPort = async () => 6677;

            const order = [];
            const seenTransportPorts = [];
            const seenInnerOptions = [];
            let failClose = false;
            const nearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                transportFactory: (opts) => {
                    seenTransportPorts.push(opts.port);
                    return {
                        packetSize: 512,
                        open: async () => {
                            order.push("transport:open");
                            return { localMac: "E2BB006329A6" };
                        },
                        dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                        close: async () => {
                            if (failClose) throw new Error("port stuck");
                            order.push("transport:close");
                        }
                    };
                },
                bridgeFactory: () => ({
                    start: async () => {
                        order.push("bridge:start");
                        return 49152;
                    },
                    stop: async () => {
                        order.push("bridge:stop");
                    }
                })
            });

            // 1. Debug facet: serialPort stays separate, allowHighRtt propagates to launch config, clean teardown order
            const debugConn = await nearDap.facets.debug.prepareConnection({});
            assert.strictEqual(debugConn.serialPort, "COM17");
            assert.strictEqual(debugConn.port, undefined);
            assert.strictEqual(debugConn.allowHighRtt, true);

            class FakeDebugController {
                constructor(options) {
                    this.options = options;
                    seenInnerOptions.push(options);
                }
                async start() {
                    order.push("openocd:start");
                    return { gdbTarget: "127.0.0.1:3344", tclPort: this.options.port, mode: "debug" };
                }
                async stop() {
                    order.push("openocd:stop");
                }
            }
            const debugServer = nearDap.facets.debug.createServer(
                { ...debugConn, port: 6679, gdbPort: 3344 },
                {},
                { OpenOcdDebugController: FakeDebugController }
            );
            const started = await debugServer.start();
            assert.strictEqual(started.tclPort, 6679);
            const decorated = nearDap.facets.debug.decorateLaunchConfig(
                { request: "launch" },
                debugServer.options,
                "stm32h7x.cfg"
            );
            assert.strictEqual(decorated.__emberprobeDownloadSpeedKhz, NEAR_DAP_FLASH_SPEED_KHZ);
            assert.strictEqual(decorated.__emberprobeAllowHighRtt, true);
            assert.strictEqual(seenTransportPorts[0], "COM17");
            assert.strictEqual(seenInnerOptions[0].port, 6679);
            assert.strictEqual(seenInnerOptions[0].serialPort, "COM17");
            assert.strictEqual(seenInnerOptions[0].probeDisplay, "Near-DAP (SLE COM17)");
            await debugServer.stop();
            assert.deepStrictEqual(order, [
                "transport:open",
                "bridge:start",
                "openocd:start",
                "openocd:stop",
                "bridge:stop",
                "transport:close"
            ]);

            // 2. Endpoint close failure surfaces PROBE_EXIT_UNCONFIRMED and retains endpoint for retry
            failClose = true;
            const retryServer = nearDap.facets.debug.createServer(
                { ...debugConn, port: 6680, gdbPort: 3345 },
                {},
                { OpenOcdDebugController: FakeDebugController }
            );
            await retryServer.start();
            await assert.rejects(retryServer.stop(), { code: "PROBE_EXIT_UNCONFIRMED" });
            failClose = false;
            assert.strictEqual(await retryServer.stop(), true);

            // 3. RTT facet + RttController stops incompatible Near-DAP streaming session and opens bridged OpenOCD RTT
            const rttOpts = await nearDap.facets.rtt.prepareOwnSessionOptions({});
            assert.strictEqual(rttOpts.serialPort, "COM17");
            assert.strictEqual(rttOpts.port, 6677);
            const rttDeferred = await nearDap.facets.rtt.prepareOwnSessionOptions({ deferTclPort: true });
            assert.strictEqual(rttDeferred.serialPort, "COM17");
            assert.strictEqual(rttDeferred.port, undefined);

            let samplingStopped = 0;
            let ownSessionStarted = 0;
            class FakeOpenOcdRttSession {
                constructor(options) {
                    this.options = options;
                    seenInnerOptions.push(options);
                    this.capabilities = { rtt: true, rttTransport: "tcp" };
                }
                async start() {
                    ownSessionStarted++;
                    return true;
                }
                async rttControl(req) {
                    if (req.operation === "start" || req.operation === "channels") {
                        return {
                            channels: {
                                up: [{ index: 0, name: "Terminal", size: 1024, flags: 0, mode: "skip" }],
                                down: [{ index: 0, name: "Input", size: 16, flags: 0, mode: "skip" }]
                            }
                        };
                    }
                    return { ok: true };
                }
                async stop() {
                    return true;
                }
            }
            const rttNearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                transportFactory: () => ({
                    packetSize: 512,
                    open: async () => ({ localMac: "E2BB006329A6" }),
                    dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                    close: async () => {}
                }),
                bridgeFactory: () => ({ start: async () => 49153, stop: async () => {} }),
                ManagedOpenOcdSession: FakeOpenOcdRttSession
            });
            const rttRegistry = new BackendRegistry();
            rttRegistry.register(rttNearDap);
            const rttRouter = new BackendRouter({
                registry: rttRegistry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });
            const rttHost = createStubHost({
                _backendRouter: rttRouter,
                _probeCoordinator: new ProbeCoordinator(),
                _debugBridge: { hasAnySession: false },
                debugLaunch: { starting: false, managedServer: null },
                _sampling: {
                    running: true,
                    session: {
                        options: { backendId: "near-dap", port: "COM17" },
                        capabilities: { rtt: false, write: true }
                    },
                    stop: async () => {
                        samplingStopped++;
                        rttHost._sampling.running = false;
                        rttHost._sampling.session = null;
                    }
                },
                _elfView: { latest: () => null },
                readElfSymbols: () => null
            });
            // Provide explicit control block address so RTT start does not need ELF parsing
            cfg["rtt.controlBlockAddress"] = "0x20000000";
            const fakeNet = {
                connect() {
                    const sock = new EventEmitter();
                    sock.destroyed = false;
                    sock.setNoDelay = () => {};
                    sock.destroy = () => {
                        sock.destroyed = true;
                        sock.emit("close");
                    };
                    setImmediate(() => sock.emit("connect"));
                    return sock;
                }
            };
            const rttCtrl = new RttController(rttHost, { vscode, net: fakeNet });
            try {
                await rttCtrl.start({ origin: "user" });
                assert.strictEqual(samplingStopped, 1, "RttController stops incompatible Near-DAP streaming session");
                assert.strictEqual(ownSessionStarted, 1, "RttController starts Near-DAP bridged OpenOCD RTT session");
                await waitFor(() => rttCtrl.status().state === "running");
                assert.strictEqual(rttCtrl.status().state, "running");
            } finally {
                await rttCtrl.stop();
            }
        }
    );

    await scenario(
        "NearDapTcpBridge serializes reconnects across closing state, supports 1024 B frames and pipelined FIFO ordering",
        async () => {
            const events = [];
            let releaseSlow = null;
            let slowDone = false;
            const bridge = new CmsisDapTcpBridge({
                transport: {
                    packetSize: 512,
                    async dapExchange(req) {
                        const cmd = req[0];
                        events.push(`start:0x${cmd.toString(16)}`);
                        if (cmd === 0x05) {
                            await new Promise((resolve) => {
                                releaseSlow = resolve;
                            });
                            slowDone = true;
                        }
                        events.push(`end:0x${cmd.toString(16)}`);
                        return Buffer.from([cmd, 0x00]);
                    }
                }
            });
            const port = await bridge.start();
            try {
                const c1 = await new Promise((resolve, reject) => {
                    const s = net.createConnection({ host: "127.0.0.1", port }, () => resolve(s));
                    s.once("error", reject);
                });
                c1.write(encodeTcpDapPacket(Buffer.from([0x05, 0x00, 0x00]), TCP_REQ_TYPE));
                await new Promise((r) => setTimeout(r, 20));
                c1.destroy();
                await new Promise((r) => setTimeout(r, 10));

                const c2 = await new Promise((resolve, reject) => {
                    const s = net.createConnection({ host: "127.0.0.1", port }, () => resolve(s));
                    s.once("error", reject);
                });
                const c2Promise = sendTcpDap(c2, Buffer.from([0x02, 0x01]));
                await new Promise((r) => setTimeout(r, 15));
                assert.ok(!events.includes("start:0x2"));

                releaseSlow();
                const c2Rsp = await c2Promise;
                assert.deepStrictEqual(c2Rsp.payload, Buffer.from([0x02, 0x00]));
                assert.ok(events.indexOf("end:0x3") < events.indexOf("start:0x2"));

                slowDone = false;
                releaseSlow = null;
                c2.write(encodeTcpDapPacket(Buffer.from([0x05, 0x00, 0x00]), TCP_REQ_TYPE));
                await new Promise((r) => setTimeout(r, 20));
                const stopPromise = bridge.stop();
                await new Promise((r) => setTimeout(r, 15));
                assert.strictEqual(slowDone, false);
                releaseSlow();
                await stopPromise;
                assert.strictEqual(slowDone, true);
            } finally {
                await bridge.stop();
            }

            let activeCount = 0;
            let maxConcurrent = 0;
            const deferreds = new Map();
            const pipelined = new CmsisDapTcpBridge({
                maxPacketCount: 6,
                transport: {
                    packetSize: 1024,
                    packetCount: 6,
                    async dapExchange(req) {
                        if (req[0] === 0x00 && req[1] === 0xfe) return Buffer.from([0x00, 0x01, 0x06]);
                        if (req[0] === 0x03) return Buffer.from([0x03, 0x00]);
                        if (req[0] === 0x06) {
                            assert.strictEqual(req.length, 1021);
                            const count = req.readUInt16LE(2);
                            const rsp = Buffer.alloc(4);
                            rsp[0] = 0x06;
                            rsp.writeUInt16LE(count, 1);
                            rsp[3] = 0x01;
                            return rsp;
                        }
                        const id = req[1];
                        activeCount++;
                        if (activeCount > maxConcurrent) maxConcurrent = activeCount;
                        try {
                            return await new Promise((resolve) => {
                                deferreds.set(id, () => resolve(Buffer.from([0x05, id, 0x01])));
                            });
                        } finally {
                            activeCount--;
                        }
                    }
                }
            });
            const pPort = await pipelined.start();
            try {
                const client = await new Promise((resolve, reject) => {
                    const sock = net.createConnection({ host: "127.0.0.1", port: pPort }, () => resolve(sock));
                    sock.once("error", reject);
                });
                const readFrames = (count) =>
                    new Promise((resolve, reject) => {
                        let buf = Buffer.alloc(0);
                        const frames = [];
                        const onData = (chunk) => {
                            buf = Buffer.concat([buf, chunk]);
                            while (buf.length >= 8) {
                                const len = buf.readUInt16LE(4);
                                if (buf.length < 8 + len) break;
                                frames.push(Buffer.from(buf.subarray(8, 8 + len)));
                                buf = buf.subarray(8 + len);
                                if (frames.length === count) {
                                    client.off("data", onData);
                                    client.off("error", onErr);
                                    resolve(frames);
                                    return;
                                }
                            }
                        };
                        const onErr = (err) => {
                            client.off("data", onData);
                            reject(err);
                        };
                        client.on("data", onData);
                        client.once("error", onErr);
                    });

                const countRsp = await sendTcpDap(client, Buffer.from([0x00, 0xfe]));
                assert.deepStrictEqual(countRsp.payload, Buffer.from([0x00, 0x01, 0x06]));

                const writeReq = Buffer.alloc(1021, 0xab);
                writeReq[0] = 0x06;
                writeReq[1] = 0x00;
                writeReq.writeUInt16LE(254, 2);
                writeReq[4] = 0x00;
                const writeRsp = await sendTcpDap(client, writeReq);
                assert.strictEqual(writeRsp.payload[0], 0x06);
                assert.strictEqual(writeRsp.payload.readUInt16LE(1), 254);

                const fourRepliesPromise = readFrames(4);
                client.write(
                    Buffer.concat([
                        encodeTcpDapPacket(Buffer.from([0x05, 1, 0]), TCP_REQ_TYPE),
                        encodeTcpDapPacket(Buffer.from([0x05, 2, 0]), TCP_REQ_TYPE),
                        encodeTcpDapPacket(Buffer.from([0x05, 3, 0]), TCP_REQ_TYPE),
                        encodeTcpDapPacket(Buffer.from([0x05, 4, 0]), TCP_REQ_TYPE)
                    ])
                );
                for (let wait = 0; wait < 20 && deferreds.size < 4; wait++) {
                    await new Promise((r) => setTimeout(r, 10));
                }
                assert.strictEqual(deferreds.size, 4);
                assert.strictEqual(maxConcurrent, 4);
                for (const id of [4, 3, 2, 1]) deferreds.get(id)();
                const fourReplies = await fourRepliesPromise;
                assert.deepStrictEqual(
                    fourReplies.map((r) => r[1]),
                    [1, 2, 3, 4]
                );
                client.destroy();
            } finally {
                await pipelined.stop();
            }
        }
    );

    await scenario("USB mode choices update the board before saving and show cold boot IDLE state", async () => {
        const { FakeClock } = require("./helpers/fake-clock");
        const clock = new FakeClock();
        const host = createStubHost({ _probeCoordinator: new ProbeCoordinator() });
        const vscode = createStubVscode({});
        const mac = "E2826BF1714E";
        const board = {
            localMac: mac,
            port: "COM7",
            boardMode: "IDLE",
            linkState: "OFF",
            wifiState: "OFF",
            wifiSaved: true,
            peerKnown: false
        };
        let serial = [board];
        const calls = [];
        let rejected = false;
        const discovery = createNearDapBackend(host, {
            clock,
            vscode,
            isSerialAvailable: () => true,
            discoverProbes: async () => serial,
            discoverWifiProbes: async () => [],
            control: {
                selectNearDapMode: async (port, mode, opts) => {
                    assert.ok(host._probeCoordinator.isActive("backendSetup"));
                    assert.equal(opts.expectedLocalMac, mac);
                    assert.equal(port, board.port);
                    calls.push(mode);
                    if (rejected) throw new Error("Rejected mode");
                    if (mode === "WIFI") {
                        return {
                            host: "192.0.2.51:4441",
                            ipv4: "192.0.2.51",
                            port: 4441,
                            state: "READY",
                            localMac: mac
                        };
                    }
                    return {
                        ...board,
                        boardMode: mode,
                        linkState: mode === "SLE" ? "SCAN" : "OFF",
                        wifiState: "OFF"
                    };
                }
            }
        }).facets.discovery;
        const card = async () => (await discovery.listPassiveProbes({ activeBackendId: "near-dap" })).cards[0];
        const configure = async (...kinds) => {
            vscode.window.showQuickPick = async (items) => {
                const kind = kinds.shift();
                return items.find((i) => i.kind === kind);
            };
            return discovery.handleCardAction({ actionId: "configure", action: (await card()).cardActions[0] });
        };
        await discovery.refreshDiscovery();
        assert.match((await card()).detail, /modeShort\.idle/);
        assert.equal((await card()).selectable, false);
        assert.equal((await card()).reasonKey, "neardap.idleReason");
        await configure("wired");
        assert.equal((await card()).icon, "usb");
        rejected = true;
        await assert.rejects(configure("sle"), /Rejected mode/);
        assert.equal(host._context.workspaceState.get("mcu.nearDapSelection").mode, "wired");
        rejected = false;
        await configure("sle");
        assert.equal((await card()).icon, "wireless");
        // Board already has wifiSaved=true, so picking "wifi" resumes in 1 click.
        await configure("wifi");
        await clock.advance(31000);
        assert.equal((await card()).icon, "wifi");
        assert.equal((await card()).selected, true);
        assert.match((await card()).detail, /192\.0\.2\.51/);
        assert.deepEqual(calls, ["WIRED", "SLE", "SLE", "WIFI"]);
        serial = [{ ...board, boardMode: "WIFI", wifiState: "RETRY", wifiEndpoint: "" }];
        await discovery.refreshDiscovery();
        assert.match((await card()).detail, /wifiRetrying/);
        assert.equal((await card()).selectable, false);
        assert.deepEqual(await discovery.discoverEndpoints(), []);
        serial = [{ ...board, boardMode: "WIRED", wifiState: "OFF" }];
        await discovery.refreshDiscovery();
        assert.equal((await card()).icon, "usb");
    });

    await scenario(
        "Tri-mode cards distinguish selection, discovery, SLE availability and changing identities",
        async () => {
            const { FakeClock } = require("./helpers/fake-clock");
            const clock = new FakeClock();
            const host = createStubHost({
                _probeCoordinator: new ProbeCoordinator(),
                _t: (k, p) => (p?.rssi ? p.rssi + " dBm" : k)
            });
            const cfg = {};
            const A = "E2826BF1714E",
                B = "E2BB006329A6",
                ip = "192.0.2.20:4441",
                other = "192.0.2.21:4441";
            const a = {
                port: "COM1",
                localMac: A,
                boardMode: "WIFI",
                wifiState: "READY",
                wifiEndpoint: ip,
                linkState: "OFF",
                pinnedMac: B
            };
            const b = { port: "COM2", localMac: B, boardMode: "SLE", linkState: "SCAN", pinnedMac: A };
            let serial = [a, b],
                wifi = [{ endpoint: ip, mac: A, rssi: -39, busy: true }];
            const vscode = createStubVscode(cfg);
            vscode.window.showQuickPick = async (items) => items.find((item) => item.kind === "wired");
            const discovery = createNearDapBackend(host, {
                vscode,
                clock,
                isSerialAvailable: () => true,
                discoverProbes: async () => serial,
                discoverWifiProbes: async () => wifi,
                control: {
                    selectNearDapMode: async (port, mode) => {
                        const base = port === "COM1" ? a : b;
                        return {
                            ...base,
                            boardMode: mode,
                            linkState: mode === "SLE" ? "SCAN" : "OFF",
                            wifiState: mode === "WIFI" ? "READY" : "OFF",
                            wifiEndpoint: mode === "WIFI" ? ip : ""
                        };
                    }
                }
            }).facets.discovery;
            const list = async () => (await discovery.listPassiveProbes({ activeBackendId: "near-dap" })).cards;
            const scan = async () => {
                await discovery.refreshDiscovery();
                return list();
            };
            const use = async (card, id) =>
                discovery.handleCardAction({ actionId: id, action: card.cardActions.find((x) => x.id === id) });
            const state = host._context.workspaceState;
            await state.update("mcu.nearDapSelection", { mode: "sle", port: "COM2", peer: A, peerSave: true });
            const cards = await scan();
            const initial = await discovery.discoverEndpoints();
            assert.deepStrictEqual(
                initial.map((e) => e.endpoint),
                ["tcp:" + ip, "serial:COM2"]
            );
            assert.deepStrictEqual(
                initial.map((e) => e.serial),
                [A, B]
            );
            await assert.rejects(discovery.prepareConnection(), { code: "NEARDAP_SLE_LINK" });
            assert.equal(cards.length, 2);
            assert.equal(cards[0].icon, "wifi");
            assert.match(cards[0].detail, /wifiBusyTag/);
            assert.match(cards[0].tooltip, /-39/);
            assert.ok(cards.every((c) => !c.detail.includes("\n")));
            assert.match(cards[1].detail, /peerWifi/);
            assert.ok(cards[1].selectable && cards[1].selected);
            await discovery.selectProbe(cards[0]);
            const wifiOptions = await discovery.prepareConnection();
            assert.equal(wifiOptions.mode, "wifi");
            assert.equal(wifiOptions.port, "");
            assert.equal(wifiOptions.expectedLocalMac, A);
            const wifiSelected = await list();
            assert.equal(wifiSelected.length, 2);
            assert.equal(wifiSelected.filter((c) => c.selected).length, 1);
            assert.ok(wifiSelected[0].selected);
            await use(wifiSelected[0], "configure");
            const wired = await list();
            assert.deepStrictEqual(
                (await discovery.discoverEndpoints()).map((e) => e.endpoint),
                ["serial:COM1", "serial:COM2"]
            );
            assert.equal(wired.length, 2);
            assert.equal(wired[0].id, cards[0].id);
            assert.equal(wired[0].icon, "usb");
            assert.ok(wired[0].selected);
            assert.equal(wired.filter((c) => c.selected).length, 1);
            assert.ok(!wired.some((c) => c.icon === "wifi"));
            const opts = await discovery.prepareConnection();
            assert.equal(opts.expectedLocalMac, A);
            assert.equal(opts.peer, "");
            assert.equal(opts.peerSave, false);
            serial = [{ ...b, port: "COM1" }];
            wifi = [];
            let result = await scan();
            assert.equal(result.length, 1);
            assert.ok(!result[0].selected);
            assert.match(result[0].detail, /changed/);
            await assert.rejects(discovery.selectProbe(cards[0]), { code: "PROBE_SELECTION_INVALID" });
            await assert.rejects(use(cards[0], "configure"), { code: "NEARDAP_BOARD_CHANGED" });
            wifi = [{ endpoint: ip, mac: A }];
            serial = [];
            await discovery.selectProbe((await scan()).find((c) => c.icon === "wifi"));
            serial = [];
            wifi = [{ endpoint: other, mac: A }];
            await clock.advance(11000);
            await discovery.detectConnectedHardware();
            result = await list();
            assert.equal(result.length, 1);
            assert.ok(!result[0].selected);
            assert.match(result[0].detail, /192\.0\.2\.21/);
            assert.doesNotMatch(result[0].detail, /192\.0\.2\.20/);
            wifi = [{ endpoint: ip, mac: B }];
            result = await scan();
            assert.ok(!result[0].selected);
            assert.match(result[0].detail, /changed/);
            // Confirmed Wi-Fi cards do not expire on an arbitrary TTL; offline boards are dropped on scan with zero ghost cards.
            await clock.advance(31000);
            assert.equal((await list()).length, 1);
            wifi = [];
            result = await scan();
            assert.equal(result.length, 1);
            assert.equal(result[0].id, "neardap:setup");
            cfg["nearDap.mode"] = "sle";
            cfg["nearDap.port"] = "auto";
            serial = [{ ...b, pinnedMac: "", peerMac: "000000000000" }];
            wifi = [];
            result = await scan();
            assert.equal(result.length, 1);
            assert.ok(result[0].selected);
            assert.match(result[0].tooltip, /unbound/);
            assert.doesNotMatch(result[0].tooltip, /paired/);
            serial = [
                { ...b, boardMode: "SLE", linkState: "READY", peerMac: A, sleRssi: -49 },
                { ...a, boardMode: "SLE", wifiEndpoint: "", wifiState: "OFF", linkState: "READY", peerMac: B }
            ];
            result = await scan();
            assert.equal(result.length, 2);
            assert.ok(result.every((c) => !c.selected));
            assert.match(result[0].detail, /link\.ready/);
            assert.match(result[0].tooltip, /-49/);
            assert.match(result[0].detail, /chooseBoard/);
            await assert.rejects(discovery.prepareConnection(), { code: "NEARDAP_AMBIGUOUS_PORT" });
            cfg["nearDap.port"] = "COM1";
            await assert.rejects(discovery.selectProbe(result[0]), { code: "PROBE_CONFIGURATION_CHANGED" });
            wifi = [{ mac: "A4C138001122", endpoint: other }];
            assert.equal((await scan()).length, 3);
            assert.equal((await discovery.discoverEndpoints()).length, 3);
        }
    );

    await scenario(
        "Wi-Fi replaces the USB card of the same MAC without nesting, duplicating, or synthesizing ghost cards",
        async () => {
            const cfg = {
                backend: "near-dap",
                "nearDap.mode": "wifi",
                "nearDap.wifiHost": "192.168.1.50:4441",
                "nearDap.port": "COM17"
            };
            const host = createStubHost({ _t: (key, params) => params?.mac || key });
            const endpoint = cfg["nearDap.wifiHost"];
            const options = {
                vscode: createStubVscode(cfg),
                isSerialAvailable: () => true,
                discoverProbes: async () => [
                    {
                        port: "COM17",
                        localMac: "E2826BF1714E",
                        boardMode: "SLE",
                        linkState: "READY",
                        peerMac: "E2BB006329A6"
                    },
                    {
                        port: "COM18",
                        localMac: "E2BB006329A6",
                        boardMode: "WIFI",
                        wifiState: "READY",
                        wifiEndpoint: endpoint
                    }
                ],
                discoverWifiProbes: async () => []
            };
            const discovery = createNearDapBackend(host, options).facets.discovery;
            const list = async (d = discovery) => (await d.listPassiveProbes({ activeBackendId: "near-dap" })).cards;
            const wifi = (cards) => cards.find((c) => c.icon === "wifi");
            // Before scanning, no ghost Wi-Fi card is synthesized from saved settings.
            assert.strictEqual(wifi(await list()), undefined);
            assert.strictEqual((await list())[0].id, "neardap:setup");
            await discovery.refreshDiscovery();
            const cards = await list();
            assert.ok(cards.every((c) => !c.groupTitle));
            assert.strictEqual(wifi(cards).title, "Near-DAP");
            assert.strictEqual(wifi(cards).trustedSerial, "E2BB006329A6");
            assert.ok(wifi(cards).selected);
            assert.ok(wifi(cards).detail.includes("192.168.1.50"));
            assert.ok(wifi(cards).detail.includes("E2BB006329A6"));
            assert.equal(cards.length, 2);
            assert.equal(cards.filter((c) => c.serial === wifi(cards).serial).length, 1);
            assert.equal(cards.filter((c) => c.selected).length, 1);
            const restarted = createNearDapBackend(host, options).facets.discovery;
            assert.strictEqual(wifi(await list(restarted)), undefined);
            host._sampling = {
                session: {
                    options: { backendId: "near-dap" },
                    stats: () => ({
                        nearDapLink: {
                            wifi: true,
                            wifiHost: "192.168.1.50",
                            wifiPort: 4441,
                            localMac: "E2826BF1714E"
                        }
                    })
                }
            };
            const updated = await list();
            assert.ok(updated.every((c) => !c.groupTitle));
            assert.strictEqual(wifi(updated).title, "Near-DAP");
            assert.ok(wifi(updated).detail.includes("E2826BF1714E"));

            // Switching to SLE or another backend never synthesizes an undiscovered saved wifiHost.
            host._sampling = null;
            cfg["nearDap.mode"] = "sle";
            const idle = createNearDapBackend(host, options).facets.discovery;
            assert.strictEqual(wifi(await list(idle)), undefined);
            cfg["nearDap.mode"] = "wifi";
            const inactiveCards = await idle.listPassiveProbes({ activeBackendId: "openocd" });
            assert.strictEqual(wifi(inactiveCards), undefined);
        }
    );

    await scenario(
        "Idle USB boards follow OS attachments without reopening serial or rediscovering Wi-Fi",
        async () => {
            const { FakeClock } = require("./helpers/fake-clock");
            const clock = new FakeClock();
            const port = "/dev/ttyUSB1";
            const board = { port, localMac: "E2BB006329A6", attachmentId: "usb:3", boardMode: "WIRED" };
            const peer = {
                port: "/dev/ttyUSB0",
                localMac: "E2826BF1714E",
                attachmentId: "usb:2",
                boardMode: "SLE",
                linkState: "SCAN"
            };
            const cfg = { backend: "near-dap", "nearDap.port": port, "nearDap.mode": "wired" };
            let scans = 0,
                broadcasts = 0;
            const discovery = createNearDapBackend(createStubHost({ _t: (key) => key }), {
                vscode: createStubVscode(cfg),
                clock,
                isSerialAvailable: () => true,
                discoverProbes: async () => {
                    scans++;
                    return [board, peer];
                },
                discoverWifiProbes: async () => {
                    broadcasts++;
                    return [];
                }
            }).facets.discovery;
            const list = async (serialAttachments) =>
                (
                    await discovery.listPassiveProbes({
                        activeBackendId: "near-dap",
                        systemInventory: { serialAttachments }
                    })
                ).cards;
            await discovery.refreshDiscovery();
            const connected = await list([board, peer]);
            assert.ok(connected[0].selected && connected[0].selectable);
            assert.equal(connected[1].icon, "wireless");
            await clock.advance(31000);
            assert.deepStrictEqual(await list([board, peer]), connected);
            await clock.advance(3600000);
            assert.deepStrictEqual(await list(undefined), connected);
            assert.deepStrictEqual(await list([board]), [connected[0]]);
            // Replacing the USB attachment clears the stale cached board instead of synthesizing a ghost card.
            const [replaced] = await list([{ ...board, attachmentId: "usb:4" }]);
            assert.equal(replaced.id, "neardap:setup");
            assert.ok(!replaced.selected && !replaced.selectable);
            const [manual] = await discovery.discoverEndpoints();
            assert.equal(manual.discoverySource, "manual");
            assert.ok(!manual.serial);
            assert.equal(scans, 1);
            assert.equal(broadcasts, 1);
        }
    );

    await scenario("USB-reported Wi-Fi survives idle time without UDP but never a replacement", async () => {
        const { FakeClock } = require("./helpers/fake-clock");
        const clock = new FakeClock();
        const localMac = "E2826BF1714E";
        const endpoint = "192.168.1.231:4441";
        const board = {
            port: "/dev/ttyUSB0",
            localMac,
            attachmentId: "usb:2",
            boardMode: "WIFI",
            wifiState: "READY",
            wifiEndpoint: endpoint
        };
        const wired = {
            port: "/dev/ttyUSB1",
            localMac: "E2BB006329A6",
            attachmentId: "usb:3",
            boardMode: "WIRED",
            wifiState: "OFF"
        };
        const host = createStubHost({ _t: (key) => key });
        await host._context.workspaceState.update("mcu.nearDapSelection", {
            mode: "wired",
            port: wired.port,
            serialMac: wired.localMac
        });
        let serial = [board, wired],
            broadcasts = 0,
            scans = 0;
        const discovery = createNearDapBackend(host, {
            vscode: createStubVscode(),
            clock,
            isSerialAvailable: () => true,
            discoverProbes: async () => {
                scans++;
                return serial;
            },
            discoverWifiProbes: async () => {
                broadcasts++;
                return [];
            }
        }).facets.discovery;
        const cards = async (serialAttachments = serial) =>
            (
                await discovery.listPassiveProbes({
                    activeBackendId: "near-dap",
                    systemInventory: { serialAttachments }
                })
            ).cards;
        await discovery.refreshDiscovery();
        const initial = await cards();
        assert.ok(initial[0].selectable && initial[1].selected);
        await clock.advance(31000);
        assert.deepStrictEqual(await cards(), initial);
        await discovery.selectProbe(initial[0]);
        await clock.advance(3600000);
        const [wifi, usb] = await cards();
        assert.ok(wifi.selected && wifi.selectable && !usb.selected);
        assert.equal((await discovery.prepareConnection()).expectedLocalMac, localMac);
        assert.equal((await discovery.discoverEndpoints())[0].endpoint, "tcp:" + endpoint);
        assert.equal(scans, 1);
        assert.equal(broadcasts, 1);
        assert.deepStrictEqual(await cards([wired]), [usb]);
        await assert.rejects(discovery.selectProbe(wifi), { code: "PROBE_SELECTION_INVALID" });
        for (const [wifiState, label] of [
            ["JOINING", "link.connecting"],
            ["DHCP", "wifiDhcpShort"],
            ["RETRY", "wifiRetrying"],
            ["READY", "unconfirmed"]
        ]) {
            serial = [{ ...board, wifiEndpoint: "", wifiState }, wired];
            await discovery.refreshDiscovery();
            const pending = (await cards()).find((c) => c.serial === localMac);
            assert.ok(!pending.selectable && !pending.selected);
            assert.ok(pending.detail.includes(label), pending.detail);
            assert.deepStrictEqual(
                (await discovery.discoverEndpoints()).map((e) => e.endpoint),
                ["serial:" + wired.port]
            );
        }
        serial = [{ ...board, localMac: "AABBCCDDEEFF" }, wired];
        await discovery.refreshDiscovery();
        const replacement = (await cards()).find((c) => c.icon === "wifi");
        assert.ok(!replacement.selected);
        assert.match(replacement.detail, /changed/);
        await assert.rejects(discovery.prepareConnection(), { code: "NEARDAP_BOARD_CHANGED" });
    });

    await scenario("Serial cards show local MACs while selection and hover details retain the port", async () => {
        const port = "/dev/ttyUSB0";
        const cfg = { backend: "near-dap", "nearDap.port": port, "nearDap.mode": "wired" };
        const host = createStubHost({
            _t: (key, params) => params?.port || key,
            _sampling: {
                session: {
                    options: { backendId: "near-dap", serialPort: port },
                    stats: () => ({ nearDapLink: { localMac: "E2826BF1714E", boardMode: "WIRED" } })
                }
            }
        });
        const backend = createNearDapBackend(host, {
            vscode: createStubVscode(cfg),
            isSerialAvailable: () => true,
            discoverProbes: async () => [
                { port, localMac: "E2826BF1714E", boardMode: "WIRED" },
                { port: "/dev/ttyUSB1", localMac: "E2BB006329A6", boardMode: "WIRED" }
            ],
            discoverWifiProbes: async () => []
        });
        const discovery = backend.facets.discovery;
        const cards = async () => (await discovery.listPassiveProbes({ activeBackendId: "near-dap" })).cards;
        assert.strictEqual((await cards())[0].title, "Near-DAP");
        assert.match((await cards())[0].detail, /E2826BF1714E/);
        cfg["nearDap.port"] = "/dev/ttyUSB1";
        assert.ok((await cards()).every((c) => !c.selected));
        await discovery.refreshDiscovery();
        const devices = await cards();
        for (const [index, mac] of ["E2826BF1714E", "E2BB006329A6"].entries()) {
            const path = "/dev/ttyUSB" + index;
            const card = devices.find((item) => item.id === "neardap:mac:" + mac);
            assert.strictEqual(card.title, "Near-DAP");
            assert.strictEqual(card.trustedSerial, mac);
            assert.ok(card.detail.includes(mac));
            assert.ok(card.detail.includes("neardap.modeShort.wired"));
            assert.ok(card.tooltip.includes(path));
            assert.strictEqual(card.selected, index === 1);
        }
    });

    await scenario(
        "Near-DAP passive cards, card actions, scanTargets, selectProbe, and assertSessionCurrent cover full adapter lifecycle",
        async () => {
            const cfg = { backend: "near-dap", "nearDap.port": "", "nearDap.mode": "sle" };
            const vscode = createStubVscode(cfg);
            let refreshed = 0;
            const host = createStubHost({
                _connectedProbes: { refresh: async () => refreshed++ },
                connectionConfigurationChanged() {},
                updateView: async () => {}
            });
            let serialBoardMode = "SLE";
            const nearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                discoverProbes: async () => [
                    {
                        port: "COM17",
                        localMac: "E2BB006329A6",
                        boardMode: serialBoardMode,
                        linkState: serialBoardMode === "SLE" ? "READY" : "OFF",
                        peerMac: serialBoardMode === "SLE" ? "E2826BF1714E" : "",
                        pinnedMac: "E2826BF1714E",
                        rssi: -34,
                        fwVersion: "0.4.0"
                    }
                ],
                discoverWifiProbes: async () => [
                    {
                        endpoint: "192.168.1.50:4441",
                        address: "192.168.1.50",
                        mac: "A4C138001122",
                        rssi: -46,
                        channel: 6
                    }
                ]
            });

            // 1. Unconfigured active Near-DAP emits a setup/scan card with zero active I/O
            const emptyActive = await nearDap.facets.discovery.listPassiveProbes({ activeBackendId: "near-dap" });
            assert.strictEqual(emptyActive.cards.length, 1);
            assert.strictEqual(emptyActive.cards[0].id, "neardap:setup");
            assert.strictEqual(emptyActive.cards[0].selectable, false);

            // Inactive & unconfigured returns []
            assert.deepStrictEqual(
                await nearDap.facets.discovery.listPassiveProbes({ activeBackendId: "openocd" }),
                []
            );

            // 2. refreshDiscovery populates both serial and Wi-Fi cache; card "scan" action is removed
            assert.strictEqual(await nearDap.facets.discovery.refreshDiscovery(), true);
            await assert.rejects(nearDap.facets.discovery.handleCardAction({ actionId: "scan" }), {
                code: "PROBE_ACTION_UNSUPPORTED"
            });
            const afterScan = await nearDap.facets.discovery.listPassiveProbes({ activeBackendId: "near-dap" });
            assert.strictEqual(afterScan.cards.length, 2);
            const serialCard = afterScan.cards.find((c) => c.id === "neardap:mac:E2BB006329A6");
            assert.ok(serialCard && serialCard.icon === "wireless");
            assert.strictEqual(serialCard.title, "Near-DAP");
            assert.strictEqual(serialCard.trustedSerial, "E2BB006329A6");
            assert.ok(serialCard.detail.includes("E2BB006329A6"));
            assert.ok(!serialCard.detail.includes("COM17"));
            assert.deepStrictEqual(
                serialCard.cardActions.map((a) => a.id),
                ["configure"]
            );
            assert.ok(afterScan.cards.some((c) => c.id === "neardap:mac:A4C138001122" && c.icon === "wifi"));

            // Card icon follows the board's true firmware boardMode (not a cached setting override).
            cfg["nearDap.mode"] = "wired";
            cfg["nearDap.port"] = "COM17";
            const stillSle = await nearDap.facets.discovery.listPassiveProbes({ activeBackendId: "near-dap" });
            assert.ok(stillSle.cards.some((c) => c.id === "neardap:mac:E2BB006329A6" && c.icon === "wireless"));
            serialBoardMode = "WIRED";
            await nearDap.facets.discovery.refreshDiscovery();
            const wiredAfterScan = await nearDap.facets.discovery.listPassiveProbes({ activeBackendId: "near-dap" });
            assert.ok(wiredAfterScan.cards.some((c) => c.id === "neardap:mac:E2BB006329A6" && c.icon === "usb"));
            serialBoardMode = "SLE";
            await nearDap.facets.discovery.refreshDiscovery();
            cfg["nearDap.mode"] = "sle";

            // 3. selectProbe stores selection in workspaceState (never writes settings.json), without serialModes cache
            delete cfg["nearDap.mode"];
            delete cfg["nearDap.port"];
            delete cfg["nearDap.wifiHost"];
            delete cfg.backend;
            await nearDap.facets.discovery.selectProbe({ id: "neardap:mac:E2BB006329A6" });
            assert.strictEqual(cfg.backend, undefined);
            assert.strictEqual(cfg["nearDap.port"], undefined);
            assert.strictEqual(cfg["nearDap.mode"], undefined);
            assert.strictEqual(host._context.workspaceState.get("mcu.backend"), "near-dap");
            assert.deepStrictEqual(host._context.workspaceState.get("mcu.nearDapSelection"), {
                mode: "sle",
                serialMac: "E2BB006329A6",
                port: "COM17"
            });

            await nearDap.facets.discovery.selectProbe({ id: "neardap:mac:A4C138001122" });
            assert.strictEqual(cfg.backend, undefined);
            assert.strictEqual(cfg["nearDap.wifiHost"], undefined);
            assert.strictEqual(cfg["nearDap.mode"], undefined);
            assert.deepStrictEqual(host._context.workspaceState.get("mcu.nearDapSelection"), {
                mode: "wifi",
                serialMac: "E2BB006329A6",
                wifiMac: "A4C138001122",
                port: "COM17",
                wifiHost: "192.168.1.50:4441"
            });

            await assert.rejects(nearDap.facets.discovery.selectProbe({ id: "invalid" }), {
                code: "PROBE_SELECTION_INVALID"
            });
            await assert.rejects(nearDap.facets.discovery.handleCardAction({ actionId: "unknown" }), {
                code: "PROBE_ACTION_UNSUPPORTED"
            });

            // 4. scanTargets runs inside withLease, returns state="complete", and drops offline Wi-Fi boards
            const scanRes = await nearDap.facets.discovery.scanTargets({ withLease: (fn) => fn() });
            assert.strictEqual(scanRes.state, "complete");
            assert.strictEqual(scanRes.target, "stm32h7x.cfg");
            assert.deepStrictEqual(scanRes.readings, []);
            assert.strictEqual(await nearDap.facets.discovery.refreshDiscovery(), true);

            // 5. assertSessionCurrent rejects missing or stale sessions, and explicit settings.json overrides workspaceState
            assert.throws(() => nearDap.assertSessionCurrent(null), { code: "PROBE_SESSION_MISSING" });
            const wifiOpts = await nearDap.facets.sampling.prepareOptions({});
            assert.strictEqual(wifiOpts.wifiHost, "192.168.1.50");
            assert.doesNotThrow(() => nearDap.assertSessionCurrent({ options: wifiOpts }));
            cfg["nearDap.wifiHost"] = "192.168.1.99:4441";
            assert.throws(() => nearDap.assertSessionCurrent({ options: wifiOpts }), {
                code: "PROBE_CONFIGURATION_CHANGED"
            });

            // 6. listWorkspaceScripts & discoverProject
            assert.deepStrictEqual(await nearDap.facets.discovery.listWorkspaceScripts(), {
                targets: ["stm32h7x.cfg"],
                interfaces: ["cmsis-dap.cfg"]
            });
            assert.ok(await nearDap.facets.discovery.discoverProject());
        }
    );

    await scenario(
        "Near-DAP debug sessions with mode='debug' stay current and preserve transport mode across wired, SLE, and Wi-Fi",
        async () => {
            const cfg = {
                backend: "near-dap",
                "nearDap.port": "COM17",
                "nearDap.mode": "wired",
                "nearDap.wifiHost": "192.168.1.50:4441"
            };
            const vscode = createStubVscode(cfg);
            const host = createStubHost();
            const nearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true
            });

            for (const mode of ["wired", "sle", "wifi"]) {
                cfg["nearDap.mode"] = mode;
                const prepared = await nearDap.facets.debug.prepareConnection({});
                assert.strictEqual(prepared.nearDapMode, mode);
                // DebugLaunch sets mode: "debug" on ManagedOpenOcdSession / BridgedOpenOcdWrapper options.
                const debugSession = { options: { ...prepared, mode: "debug" } };
                assert.doesNotThrow(
                    () => nearDap.assertSessionCurrent(debugSession),
                    `expected Near-DAP debug session in ${mode} mode to stay current`
                );
                assert.strictEqual(nearDap.facets.sampling.canKeepSession({ session: debugSession }), true);
                const id = nearDap.connectionIdentity(debugSession.options);
                assert.strictEqual(id.settingsFingerprint.mode, mode, `identity must keep ${mode}, not "debug"`);

                // Switching configured transport mode invalidates the debug session.
                cfg["nearDap.mode"] = mode === "wired" ? "sle" : "wired";
                assert.throws(() => nearDap.assertSessionCurrent(debugSession), {
                    code: "PROBE_CONFIGURATION_CHANGED"
                });
                assert.strictEqual(nearDap.facets.sampling.canKeepSession({ session: debugSession }), false);
            }
        }
    );

    await scenario(
        "Protocol v3 delegates Debug/RTT and Flash SLE policy to firmware profiles and recommendedPipeline, and CmsisDapTcpBridge records transport errors",
        async () => {
            // 1) openNearDapOpenOcdEndpoint passes profile="debug-rtt" for SLE and "default" for wired
            const seenDebugOpts = [];
            const debugEndpoint = await openNearDapOpenOcdEndpoint({
                mode: "sle",
                port: "COM17",
                transportFactory: (opts) => {
                    seenDebugOpts.push(opts);
                    return {
                        packetSize: 1024,
                        open: async () => ({
                            localMac: "E2BB006329A6",
                            connInterval: 0x14,
                            sleRssi: -52
                        }),
                        dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                        close: async () => {}
                    };
                }
            });
            assert.strictEqual(seenDebugOpts[0].profile, "debug-rtt");
            assert.strictEqual(debugEndpoint.status.connInterval, 0x14);
            await debugEndpoint.close();

            // 2) withNearDapFlashEndpoint delegates pipeline depth directly to firmware recommendedPipeline
            let capturedPipelineReady = null;
            let fwRecommendedPipeline = 3;
            await withNearDapFlashEndpoint(
                {
                    mode: "sle",
                    port: "COM17",
                    negotiatedLimit: 3,
                    transportFactory: (opts) => {
                        assert.strictEqual(opts.profile, "flash");
                        return {
                            packetSize: 1024,
                            open: async () => ({
                                localMac: "E2BB006329A6",
                                connInterval: 0x0c,
                                sleRssi: -50,
                                recommendedPipeline: fwRecommendedPipeline
                            }),
                            queryStatus: async () => ({
                                recommendedPipeline: fwRecommendedPipeline
                            }),
                            dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                            close: async () => {}
                        };
                    },
                    bridgeFactory: (opts) => {
                        capturedPipelineReady = opts.pipelineReady;
                        return { start: async () => 49154, stop: async () => {} };
                    }
                },
                async () => {
                    assert.strictEqual(await capturedPipelineReady(), 3, "uses firmware recommendedPipeline=3");
                    fwRecommendedPipeline = 1;
                    assert.strictEqual(await capturedPipelineReady(), 1, "drops to w=1 when firmware recommends 1");
                }
            );

            // 3) CmsisDapTcpBridge captures transport failure in lastError and notifies onError before closing socket.
            const bridgeErrors = [];
            const errBridge = new CmsisDapTcpBridge({
                onError: (err) => bridgeErrors.push(err),
                transport: {
                    packetSize: 512,
                    async dapExchange() {
                        throw Object.assign(new Error("SLE command timeout"), { code: "NEARDAP_TIMEOUT" });
                    }
                }
            });
            const errPort = await errBridge.start();
            try {
                const client = await new Promise((resolve, reject) => {
                    const s = net.createConnection({ host: "127.0.0.1", port: errPort }, () => resolve(s));
                    s.once("error", reject);
                });
                const closedPromise = new Promise((resolve) => client.once("close", resolve));
                client.write(encodeTcpDapPacket(Buffer.from([0x00, 0xfe]), TCP_REQ_TYPE));
                await closedPromise;
                assert.strictEqual(bridgeErrors.length, 1);
                assert.strictEqual(bridgeErrors[0].code, "NEARDAP_TIMEOUT");
                assert.strictEqual(errBridge.lastError?.code, "NEARDAP_TIMEOUT");
            } finally {
                await errBridge.stop();
            }
        }
    );

    await scenario(
        "Linux serial Koffi binding uses intptr_t + de-asserts DTR/RTS, and Flash clamps firmware recommendedPipeline via CmsisDapTcpBridge telemetry",
        async () => {
            const {
                LinuxSerialPort,
                LINUX_TIOCMBIC,
                LINUX_TIOCM_DTR,
                LINUX_TIOCM_RTS,
                getLinuxSerialApi
            } = require("../src/hardware/serialTransport");

            // 1) Linux Koffi binding uses intptr_t (never ssize_t) for read/write
            const boundSignatures = [];
            const fakeKoffi = {
                load() {
                    return {
                        func(sig) {
                            boundSignatures.push(sig);
                            return () => 0;
                        }
                    };
                }
            };
            const realSignatures = [];
            const api = getLinuxSerialApi(() => fakeKoffi);
            assert.ok(api && typeof api.read === "function" && typeof api.write === "function");
            for (const sig of boundSignatures) {
                realSignatures.push(sig);
                assert.ok(!sig.includes("ssize_t"), `must not bind ssize_t: ${sig}`);
            }

            // 2) LinuxSerialPort._open() de-asserts DTR + RTS via TIOCMBIC(0x0006)
            const ioctlPtrCalls = [];
            const linuxPort = new LinuxSerialPort("/dev/ttyUSB1", 115200, {
                api: {
                    koffi: { errno: () => 0 },
                    open: () => 42,
                    close: () => 0,
                    read: () => 0,
                    write: () => 0,
                    ioctlInt: () => 0,
                    ioctlPtr: (fd, req, buf) => {
                        ioctlPtrCalls.push({ fd, req, mask: buf.length >= 4 ? buf.readUInt32LE(0) : 0 });
                        return 0;
                    },
                    poll: () => 0
                }
            });
            try {
                const clearModem = ioctlPtrCalls.find((c) => c.req === LINUX_TIOCMBIC);
                assert.ok(clearModem, "LinuxSerialPort must invoke TIOCMBIC on open");
                assert.strictEqual(clearModem.mask, LINUX_TIOCM_DTR | LINUX_TIOCM_RTS);
            } finally {
                await linuxPort.close();
            }

            // 3) withNearDapFlashEndpoint + CmsisDapTcpBridge negotiate DAPP v1 using firmware recommendedPipeline clamped by negotiatedLimit
            let recommendedPipeline = 3;
            let createdTransportOpts = null;
            await withNearDapFlashEndpoint(
                {
                    mode: "sle",
                    port: "/dev/ttyUSB1",
                    forceSleInterval: 12,
                    negotiatedLimit: 2,
                    transportFactory: (opts) => {
                        createdTransportOpts = opts;
                        return {
                            packetSize: 1024,
                            packetCount: 6,
                            open: async () => ({
                                localMac: "E2BB006329A6",
                                connInterval: 12,
                                txPhy: "4M",
                                mcs: 10,
                                sleRssi: -55,
                                recommendedPipeline
                            }),
                            queryStatus: async () => ({
                                recommendedPipeline
                            }),
                            dapExchange: async (req) => {
                                if (req[0] === 0x00 && req[1] === 0xff) return Buffer.from([0x00, 0x02, 0x00, 0x04]);
                                if (req[0] === 0x00 && req[1] === 0xfe) return Buffer.from([0x00, 0x01, 0x06]);
                                return Buffer.from([req[0], 0x00]);
                            },
                            close: async () => {}
                        };
                    }
                },
                async (ep) => {
                    assert.strictEqual(createdTransportOpts.profile, "flash");
                    assert.strictEqual(createdTransportOpts.sleInterval, 12);
                    assert.strictEqual(createdTransportOpts.forceSleInterval, true);
                    assert.strictEqual(ep.negotiatedLimit, 2);

                    const sendDap = (sock, payload) =>
                        new Promise((resolve, reject) => {
                            let buf = Buffer.alloc(0);
                            const onData = (chunk) => {
                                buf = Buffer.concat([buf, chunk]);
                                if (buf.length >= 8) {
                                    const len = buf.readUInt16LE(4);
                                    if (buf.length >= 8 + len) {
                                        sock.off("data", onData);
                                        resolve(buf.subarray(8, 8 + len));
                                    }
                                }
                            };
                            sock.on("data", onData);
                            sock.once("error", reject);
                            sock.write(encodeTcpDapPacket(payload, TCP_REQ_TYPE));
                        });

                    for (const [fwRec, expectedLimit] of [
                        [3, 2],
                        [2, 2],
                        [1, 1]
                    ]) {
                        recommendedPipeline = fwRec;
                        const client = await new Promise((resolve, reject) => {
                            const s = net.createConnection({ host: ep.host, port: ep.port }, () => resolve(s));
                            s.once("error", reject);
                        });
                        try {
                            const szRsp = await sendDap(client, Buffer.from([0x00, 0xff]));
                            const offeredDapp = szRsp.length === 9;
                            assert.strictEqual(offeredDapp, expectedLimit > 1, `fwRec ${fwRec} offer mismatch`);
                            const cntReq = offeredDapp
                                ? Buffer.from([0x00, 0xfe, 0x44, 0x41, 0x50, 0x50, 0x01])
                                : Buffer.from([0x00, 0xfe]);
                            const cntRsp = await sendDap(client, cntReq);
                            assert.strictEqual(cntRsp[2], expectedLimit, `fwRec ${fwRec} packetCount mismatch`);
                            const tel = ep.getBridgeTelemetry();
                            assert.strictEqual(tel.finalPacketCount, expectedLimit);
                            assert.strictEqual(tel.clientAckedDappV1, expectedLimit > 1);
                            assert.ok(tel.peakInFlight >= 1);
                        } finally {
                            await new Promise((resolve) => {
                                client.once("close", resolve);
                                client.destroy();
                            });
                            await new Promise((resolve) => setTimeout(resolve, 15));
                        }
                    }
                }
            );
        }
    );

    await scenario(
        "Switching an SLE board to Wi-Fi immediately clears peer board stale SLE-connected card, and selectProbe never mutates hardware",
        async () => {
            const A = "E2826BF1714E";
            const B = "E2BB006329A6";
            const host = createStubHost({ _probeCoordinator: new ProbeCoordinator() });
            const vscode = createStubVscode({});
            const serial = [
                {
                    port: "COM1",
                    localMac: A,
                    boardMode: "SLE",
                    linkState: "READY",
                    peerMac: B,
                    pinnedMac: B,
                    sleRssi: -45,
                    wifiSaved: true
                },
                {
                    port: "COM2",
                    localMac: B,
                    boardMode: "SLE",
                    linkState: "READY",
                    peerMac: A,
                    pinnedMac: A,
                    sleRssi: -47
                }
            ];
            let selectModeCalls = 0;
            const discovery = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                discoverProbes: async () => serial,
                discoverWifiProbes: async () => [],
                control: {
                    selectNearDapMode: async (port, mode) => {
                        selectModeCalls++;
                        assert.equal(port, "COM1");
                        assert.equal(mode, "WIFI");
                        return {
                            host: "192.168.1.88:4441",
                            ipv4: "192.168.1.88",
                            port: 4441,
                            state: "READY",
                            localMac: A,
                            rssi: -40
                        };
                    }
                }
            }).facets.discovery;

            await discovery.refreshDiscovery();
            const before = (await discovery.listPassiveProbes({ activeBackendId: "near-dap" })).cards;
            assert.equal(before.length, 2);
            assert.match(before[0].detail, /link\.ready/);
            assert.match(before[1].detail, /link\.ready/);

            // Selecting cards must NEVER call selectNearDapMode or open serial ports.
            await discovery.selectProbe(before[0]);
            await discovery.selectProbe(before[1]);
            assert.equal(selectModeCalls, 0);

            // Switch Board A to Wi-Fi (1-click resume since wifiSaved=true).
            vscode.window.showQuickPick = async (items) => items.find((item) => item.kind === "wifi");
            await discovery.handleCardAction({ actionId: "configure", action: before[0].cardActions[0] });
            assert.equal(selectModeCalls, 1);

            // Without even re-scanning COM2, Board A is a pure Wi-Fi card and Board B immediately loses stale link.ready!
            const after = (await discovery.listPassiveProbes({ activeBackendId: "near-dap" })).cards;
            const cardA = after.find((c) => c.serial === A);
            const cardB = after.find((c) => c.serial === B);
            assert.equal(cardA.icon, "wifi");
            assert.match(cardA.detail, /192\.168\.1\.88/);
            assert.doesNotMatch(cardA.detail, /link\.ready/);
            assert.equal(cardB.icon, "wireless");
            assert.doesNotMatch(cardB.detail, /link\.ready/);
            assert.match(cardB.detail, /peerWifi/);
            assert.equal(cardB.selectable, true);
        }
    );

    await scenario(
        "Event-driven attachment probing probes newly plugged USB boards once without periodic polling, and IDLE boards refuse connection",
        async () => {
            const { FakeClock } = require("./helpers/fake-clock");
            const { waitFor } = require("./helpers/wait");
            const clock = new FakeClock();
            let refreshed = 0;
            const host = createStubHost({
                _t: (k, p) => (p?.mac ? `${k}:${p.mac}` : k),
                _connectedProbes: { refresh: async () => refreshed++ }
            });
            const cfg = { backend: "near-dap", "nearDap.port": "/dev/ttyUSB0", "nearDap.mode": "wired" };
            let probeCalls = 0;
            let nextMode = "IDLE";
            const discovery = createNearDapBackend(host, {
                vscode: createStubVscode(cfg),
                clock,
                isSerialAvailable: () => true,
                discoverWifiProbes: async () => [],
                listCandidates: async () => [
                    { port: "/dev/ttyUSB0", vid: "1a86", pid: "7523", name: "USB-SERIAL CH340" }
                ],
                probePort: async (port) => {
                    probeCalls++;
                    return {
                        ok: true,
                        port,
                        localMac: "E2826BF1714E",
                        boardMode: nextMode,
                        linkState: "OFF",
                        wifiState: "OFF",
                        fwVersion: "0.4.0"
                    };
                }
            }).facets.discovery;

            // Production listSerialAttachments emits only { port, attachmentId } (no vid/pid).
            const att1 = [{ port: "/dev/ttyUSB0", attachmentId: "usb:1" }];
            const list = async (serialAttachments) => {
                const result = await discovery.listPassiveProbes({
                    activeBackendId: "near-dap",
                    readOnly: true,
                    systemInventory: { serialAttachments }
                });
                void discovery.onSerialAttachments(serialAttachments);
                return result.cards;
            };
            for (const activeBackendId of ["openocd", "near-dap"]) {
                await discovery.listPassiveProbes({
                    activeBackendId,
                    readOnly: true,
                    systemInventory: { serialAttachments: att1 }
                });
            }
            await list([{ port: "/dev/ttyUSB1", name: "CH340", vid: "1a86", pid: "7523" }]);
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(probeCalls, 0);
            await list(att1);
            await waitFor(() => refreshed >= 1, "initial attachment probe did not refresh", 1000);
            assert.equal(probeCalls, 1);

            // Repeated passive UI refreshes across 10 minutes perform ZERO additional serial probes.
            for (let i = 0; i < 5; i++) {
                await clock.advance(120000);
                const cards = await list(att1);
                assert.equal(cards.length, 1);
                assert.match(cards[0].detail, /modeShort\.idle/);
                assert.equal(cards[0].selectable, false);
                assert.equal(cards[0].reasonKey, "neardap.idleReason");
            }
            assert.equal(probeCalls, 1);
            await assert.rejects(discovery.prepareConnection(), { code: "NEARDAP_BOARD_IDLE" });

            // Unplugging drops the card; re-plugging triggers exactly ONE new probe.
            assert.equal(
                (await list([])).find((c) => c.serial === "E2826BF1714E"),
                undefined
            );
            nextMode = "WIRED";
            const att2 = [{ port: "/dev/ttyUSB0", attachmentId: "usb:2" }];
            await list(att2);
            await waitFor(() => refreshed >= 2, "replug attachment probe did not refresh", 1000);
            assert.equal(probeCalls, 2);
            const afterReplug = await list(att2);
            assert.equal(afterReplug[0].icon, "usb");
            assert.equal(afterReplug[0].selectable, true);
            await list([{ port: "/dev/ttyUSB3", name: "Near-DAP E528H", attachmentId: "usb:3" }]);
            await waitFor(() => probeCalls === 3, "dedicated Near-DAP attachment was missed", 1000);
        }
    );

    await scenario(
        "Passive UDP 4441 READY announce registers Wi-Fi board immediately and invalidates its USB SLE peer",
        async () => {
            const A = "E2826BF1714E";
            const B = "E2BB006329A6";
            let refreshed = 0;
            let onProbeCb = null;
            const host = createStubHost({
                _t: (k, p) => (p?.mac ? `${k}:${p.mac}` : k),
                _connectedProbes: { refresh: async () => refreshed++ }
            });
            const discovery = createNearDapBackend(host, {
                vscode: createStubVscode({}),
                isSerialAvailable: () => true,
                discoverProbes: async () => [
                    {
                        port: "COM2",
                        localMac: B,
                        boardMode: "SLE",
                        linkState: "READY",
                        peerMac: A,
                        pinnedMac: A
                    }
                ],
                discoverWifiProbes: async () => [],
                passiveWifiListenerFactory: ({ onProbe }) => {
                    onProbeCb = onProbe;
                    return { close() {} };
                }
            }).facets.discovery;

            await discovery.refreshDiscovery();
            assert.ok(typeof onProbeCb === "function");
            onProbeCb({ endpoint: "192.168.1.77:4441", mac: A, rssi: -41, channel: 1 });

            assert.equal(refreshed, 1);
            const cards = (await discovery.listPassiveProbes({ activeBackendId: "near-dap" })).cards;
            const cardA = cards.find((c) => c.serial === A);
            const cardB = cards.find((c) => c.serial === B);
            assert.ok(cardA && cardA.icon === "wifi");
            assert.match(cardA.detail, /192\.168\.1\.77/);
            assert.ok(cardB && cardB.icon === "wireless");
            assert.doesNotMatch(cardB.detail, /link\.ready/);
            assert.match(cardB.detail, /peerWifi/);
        }
    );

    await scenario(
        "Flash endpoint open feeds live SLE READY status back to both symmetric USB cards and refreshes sidebar",
        async () => {
            const A = "E2BB006329A6";
            const B = "E2826BF1714E";
            let refreshed = 0;
            const host = createStubHost({
                _t: (k, p) => (p?.mac ? `${k}:${p.mac}` : k),
                _connectedProbes: { refresh: async () => refreshed++ }
            });
            const backend = createNearDapBackend(host, {
                vscode: createStubVscode({}),
                isSerialAvailable: () => true,
                discoverProbes: async () => [
                    { port: "/dev/ttyUSB0", localMac: A, boardMode: "SLE", linkState: "SCAN", pinnedMac: B },
                    { port: "/dev/ttyUSB1", localMac: B, boardMode: "SLE", linkState: "SCAN", pinnedMac: A }
                ],
                discoverWifiProbes: async () => [],
                transportFactory: () => ({
                    packetSize: 1024,
                    open: async () => ({
                        boardMode: "SLE",
                        linkState: "READY",
                        localMac: A,
                        peerMac: B,
                        pinnedMac: B,
                        peerPinned: true,
                        sleRssi: -28
                    }),
                    dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                    close: async () => {}
                }),
                bridgeFactory: () => ({ start: async () => 49155, stop: async () => {} })
            });

            const disc = backend.facets.discovery;
            await disc.refreshDiscovery();
            const before = (await disc.listPassiveProbes({ activeBackendId: "near-dap" })).cards;
            assert.match(before[0].detail, /link\.searching/);
            assert.match(before[1].detail, /link\.searching/);

            await backend.facets.flash.withEndpoint({ mode: "sle", port: "/dev/ttyUSB0" }, async () => {});
            assert.ok(refreshed >= 1, "flash endpoint open should trigger sidebar refresh");

            const after = (await disc.listPassiveProbes({ activeBackendId: "near-dap" })).cards;
            const cardA = after.find((c) => c.serial === A);
            const cardB = after.find((c) => c.serial === B);
            assert.match(cardA.detail, /link\.ready/);
            assert.match(cardA.tooltip, /E2826BF1714E/);
            assert.match(cardB.detail, /link\.ready/);
            assert.match(cardB.tooltip, /E2BB006329A6/);
        }
    );

    await scenario(
        "Direct runner reuses parked AT handle across chipInfo, controlAndRead and fault reads with one IO retry",
        async () => {
            const cfg = {
                backend: "near-dap",
                "nearDap.port": "/dev/ttyUSB1",
                "nearDap.mode": "sle",
                "nearDap.flashKeepAliveMs": 30000
            };
            const vscode = createStubVscode(cfg);
            const coordinator = new ProbeCoordinator();
            const host = createStubHost({
                _probeCoordinator: coordinator,
                _backendRouter: { generation: 1 },
                _faultService: {
                    read: async (_opts, _fn, reader) => ({ fault: await reader() })
                }
            });
            const startArgs = [];
            const stopArgs = [];
            const seenOptions = [];
            let failNextParkedStart = false;
            let failNextTask = false;
            const parkedHandle = { closed: 0, closeIdle: () => parkedHandle.closed++ };
            class FakeParkedSession {
                constructor(opts) {
                    seenOptions.push(opts);
                    this.stopped = false;
                }
                async start(idleSerial = null) {
                    startArgs.push(idleSerial);
                    if (idleSerial && failNextParkedStart) {
                        failNextParkedStart = false;
                        throw Object.assign(new Error("unplugged"), { code: "NEARDAP_IO" });
                    }
                }
                async readChipInfo() {
                    if (failNextTask) {
                        failNextTask = false;
                        throw Object.assign(new Error("read failed"), { code: "NEARDAP_SWD_FAULT" });
                    }
                    return { mcu: "STM32H750", targetState: "running" };
                }
                async controlTarget(action) {
                    return { state: action === "pause" ? "halted" : "running" };
                }
                async readFaultInfo() {
                    return { cfsr: 0, hfsr: 0 };
                }
                async stop(opts = {}) {
                    stopArgs.push(Boolean(opts.park));
                    if (opts.park) opts.park(parkedHandle);
                    return true;
                }
            }
            const nearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                SessionClass: FakeParkedSession
            });

            // 1. Cold chipInfo.read parks the handle.
            const l1 = coordinator.acquire("chipInfo");
            await nearDap.facets.chipInfo.read({});
            l1.release();

            // 2. controlAndRead reuses parked handle in a single session and skips duplicate identity check.
            const l2 = coordinator.acquire("chipInfo");
            const transitions = [];
            const info = await nearDap.facets.chipInfo.controlAndRead({}, "pause", {
                onTransition: (res) => transitions.push(res.state)
            });
            l2.release();
            assert.strictEqual(info.mcu, "STM32H750");
            assert.deepStrictEqual(transitions, ["halted"]);

            // 3. fault.read reuses the same parked handle.
            const l3 = coordinator.acquire("chipInfo");
            await nearDap.facets.fault.read({}, () => []);
            l3.release();

            assert.deepStrictEqual(startArgs, [null, parkedHandle, parkedHandle]);
            assert.ok(seenOptions.every((opts) => opts.skipIdentityCheck === true));

            // 4. Stale parked handle raising NEARDAP_IO retries once with a fresh open and re-parks.
            failNextParkedStart = true;
            const l4 = coordinator.acquire("chipInfo");
            await nearDap.facets.chipInfo.read({});
            l4.release();
            assert.strictEqual(startArgs.length, 5);
            assert.strictEqual(startArgs[3], parkedHandle);
            assert.strictEqual(startArgs[4], null);

            // 5. Task failure must never park the handle.
            failNextTask = true;
            const l5 = coordinator.acquire("chipInfo");
            await assert.rejects(nearDap.facets.chipInfo.read({}), { code: "NEARDAP_SWD_FAULT" });
            l5.release();
            assert.strictEqual(stopArgs.at(-1), false);
            assert.strictEqual(parkedHandle.closed, 0);
            coordinator.close();
            assert.strictEqual(parkedHandle.closed, 0);
        }
    );

    await scenario(
        "Cortex-M chip and fault reads batch via readRanges and fall back to per-register reads on SWD fault",
        async () => {
            const wordBuf = (v) => {
                const b = Buffer.alloc(4);
                b.writeUInt32LE(v >>> 0, 0);
                return b;
            };
            const mem = new Map([
                [0xe000ed00, wordBuf(0x411fc271)], // CPUID Cortex-M7 r1p1
                [0x5c001000, wordBuf(0x10036450)], // STM32H7 DBGMCU_IDCODE
                [0x1ff1e880, wordBuf(0x00000080)], // 128 KiB flash
                [0x1ff1e800, Buffer.concat([wordBuf(1), wordBuf(2), wordBuf(3)])],
                [0xe000edf0, wordBuf(0)], // DHCSR running
                [0xe000ed28, wordBuf(0x00000400)], // CFSR
                [0xe000ed2c, wordBuf(0x40000000)] // HFSR
            ]);
            const rangeCalls = [];
            const singleCalls = [];
            let failRanges = false;
            const memory = {
                readRanges: async (ranges) => {
                    rangeCalls.push(ranges.length);
                    if (failRanges) {
                        throw Object.assign(new Error("swd fault"), { code: "NEARDAP_SWD_FAULT" });
                    }
                    return ranges.map(({ address, size }) => {
                        const existing = mem.get(address);
                        return existing && existing.length === size ? existing : Buffer.alloc(size);
                    });
                },
                read: async (address, size) => {
                    singleCalls.push(address);
                    const existing = mem.get(address);
                    return existing && existing.length === size ? existing : Buffer.alloc(size);
                }
            };

            const chip = await readChipInfo(memory, {
                target: "stm32h7x.cfg",
                clockHz: 4000000,
                canWrite: false,
                probeName: "Near-DAP"
            });
            assert.strictEqual(chip.core, "Cortex-M7");
            assert.strictEqual(chip.targetState, "running");
            assert.strictEqual(rangeCalls.length, 1);
            assert.strictEqual(singleCalls.length, 0);

            const fault = await readFaultInfo(memory, false, { probeLabel: "Near-DAP" });
            assert.strictEqual(fault.values.cfsr, 0x00000400);
            assert.strictEqual(fault.values.hfsr, 0x40000000);
            assert.strictEqual(rangeCalls.length, 2);
            assert.strictEqual(singleCalls.length, 0);

            failRanges = true;
            const chipFallback = await readChipInfo(memory, {
                target: "stm32h7x.cfg",
                clockHz: 4000000,
                canWrite: false,
                probeName: "Near-DAP"
            });
            assert.strictEqual(chipFallback.core, "Cortex-M7");
            assert.ok(singleCalls.length >= 7);

            const beforeFaultSingle = singleCalls.length;
            const faultFallback = await readFaultInfo(memory, false, { probeLabel: "Near-DAP" });
            assert.strictEqual(faultFallback.values.cfsr, 0x00000400);
            assert.ok(singleCalls.length > beforeFaultSingle);
        }
    );

    console.log("Near-DAP backend and TCP bridge tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
