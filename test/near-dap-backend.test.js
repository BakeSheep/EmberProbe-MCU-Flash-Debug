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
const { NearDapTcpBridge } = require("../src/nearDapTcpBridge");
const {
    NEAR_DAP_FLASH_SLE_INTERVAL,
    NEAR_DAP_FLASH_SPEED_KHZ,
    NEAR_DAP_DEBUG_DMA_SLE_INTERVAL,
    NEAR_DAP_STRONG_RSSI_DBM,
    NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS,
    flashSleIntervalFor,
    dmaDebugIntervalFor,
    isWeakSleRssi,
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
        const bridge = new NearDapTcpBridge({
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
            assert.strictEqual(registry.allCommands().length, 4);
            assert.ok(registry.getCommand("mcu-vscode.nearDapConfigure"));

            const router = new BackendRouter({
                registry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });

            // OpenOCD remains untouched when backend === "openocd" even if nearDap.port is set.
            cfg["nearDap.port"] = "COM17";
            assert.strictEqual(router.activeBackend().id, "openocd");
            assert.strictEqual(router.resolveSamplingBackend({}, []).backend.id, "openocd");
            assert.strictEqual(router.samplingLimits().maxFrequencyHz, 200);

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
            const bridge = new NearDapTcpBridge({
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
                    const real = new NearDapTcpBridge({ transport });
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
            assert.strictEqual(transportOptsSeen[0].sleInterval, NEAR_DAP_FLASH_SLE_INTERVAL);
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
            assert.strictEqual(transportOptsSeen[1].sleInterval, 0);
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
            const bridge = new NearDapTcpBridge({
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
            const pipelined = new NearDapTcpBridge({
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
            const nearDap = createNearDapBackend(host, {
                vscode,
                isSerialAvailable: () => true,
                discoverProbes: async () => [
                    {
                        port: "COM17",
                        localMac: "E2BB006329A6",
                        peerMac: "E2826BF1714E",
                        pinnedMac: "E2826BF1714E",
                        rssi: -34,
                        fwVersion: "0.2.0"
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

            // 2. Card action "scan" populates both serial and Wi-Fi cache
            assert.strictEqual(await nearDap.facets.discovery.handleCardAction({ actionId: "scan" }), true);
            assert.strictEqual(refreshed, 1);
            const afterScan = await nearDap.facets.discovery.listPassiveProbes({ activeBackendId: "near-dap" });
            assert.strictEqual(afterScan.cards.length, 2);
            const serialCard = afterScan.cards.find((c) => c.id === "near-dap:COM17");
            assert.ok(serialCard && serialCard.icon === "wireless");
            assert.deepStrictEqual(
                serialCard.cardActions.map((a) => a.id),
                ["configure", "scan"]
            );
            assert.ok(afterScan.cards.some((c) => c.id === "neardap:wifi:192.168.1.50:4441" && c.icon === "wifi"));

            // Wired mode cards use the clean USB icon (not the legacy DB-9 serial icon)
            cfg["nearDap.mode"] = "wired";
            const wiredAfterScan = await nearDap.facets.discovery.listPassiveProbes({ activeBackendId: "near-dap" });
            assert.ok(wiredAfterScan.cards.some((c) => c.id === "near-dap:COM17" && c.icon === "usb"));
            cfg["nearDap.mode"] = "sle";

            // 3. selectProbe selects serial board or Wi-Fi endpoint and sets backend = "near-dap"
            cfg.backend = "openocd";
            await nearDap.facets.discovery.selectProbe({ id: "near-dap:COM17" });
            assert.strictEqual(cfg.backend, "near-dap");
            assert.strictEqual(cfg["nearDap.port"], "COM17");
            assert.strictEqual(cfg["nearDap.mode"], "sle");

            await nearDap.facets.discovery.selectProbe({ id: "neardap:wifi:192.168.1.50:4441" });
            assert.strictEqual(cfg.backend, "near-dap");
            assert.strictEqual(cfg["nearDap.mode"], "wifi");
            assert.strictEqual(cfg["nearDap.wifiHost"], "192.168.1.50:4441");

            await assert.rejects(nearDap.facets.discovery.selectProbe({ id: "invalid" }), {
                code: "PROBE_SELECTION_INVALID"
            });
            await assert.rejects(nearDap.facets.discovery.handleCardAction({ actionId: "unknown" }), {
                code: "PROBE_ACTION_UNSUPPORTED"
            });

            // 4. scanTargets runs inside withLease and populates cache
            const scanRes = await nearDap.facets.discovery.scanTargets({ withLease: (fn) => fn() });
            assert.strictEqual(scanRes.target, "stm32h7x.cfg");
            assert.deepStrictEqual(scanRes.readings, []);

            // 5. assertSessionCurrent rejects missing or stale sessions
            assert.throws(() => nearDap.assertSessionCurrent(null), { code: "PROBE_SESSION_MISSING" });
            const wifiOpts = await nearDap.facets.sampling.prepareOptions({});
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
        "Weak SLE RSSI relaxes Debug/RTT and Flash intervals to 4.00 ms, gates Flash pipelining to w=1, and NearDapTcpBridge records transport errors",
        async () => {
            assert.strictEqual(NEAR_DAP_DEBUG_DMA_SLE_INTERVAL, 0x14);
            assert.strictEqual(NEAR_DAP_STRONG_RSSI_DBM, -75);
            assert.strictEqual(dmaDebugIntervalFor({ mode: "sle" }), 0x14);
            assert.strictEqual(dmaDebugIntervalFor({ mode: "sle", sleInterval: 0x20 }), 0x14);
            assert.strictEqual(dmaDebugIntervalFor({ mode: "sle", sleInterval: 0x28 }), 0x28);
            assert.strictEqual(isWeakSleRssi(-90), true);
            assert.strictEqual(isWeakSleRssi(-76), true);
            assert.strictEqual(isWeakSleRssi(-75), false);
            assert.strictEqual(isWeakSleRssi(-35), false);
            assert.strictEqual(isWeakSleRssi(null), false);
            assert.strictEqual(isWeakSleRssi(0), false);

            // 1) openNearDapOpenOcdEndpoint uses 2.50 ms DMA interval on strong signal and steps up to 4.00 ms on weak RSSI.
            const seenDebugOpts = [];
            const setIntvCalls = [];
            const strongEndpoint = await openNearDapOpenOcdEndpoint({
                mode: "sle",
                port: "COM17",
                transportFactory: (opts) => {
                    seenDebugOpts.push(opts);
                    return {
                        packetSize: 1024,
                        open: async () => ({
                            localMac: "E2BB006329A6",
                            connInterval: opts.sleRxDmaInterval,
                            sleRssi: -52
                        }),
                        setConnInterval: async (slots) => {
                            setIntvCalls.push(slots);
                            return { ok: true, status: { connInterval: slots, sleRssi: -52 } };
                        },
                        dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                        close: async () => {}
                    };
                }
            });
            assert.strictEqual(seenDebugOpts[0].sleRxDmaInterval, NEAR_DAP_DEBUG_DMA_SLE_INTERVAL);
            assert.strictEqual(strongEndpoint.status.connInterval, 0x14);
            assert.deepStrictEqual(setIntvCalls, []);
            await strongEndpoint.close();

            const weakEndpoint = await openNearDapOpenOcdEndpoint({
                mode: "sle",
                port: "COM17",
                transportFactory: (opts) => ({
                    packetSize: 1024,
                    open: async () => ({
                        localMac: "E2BB006329A6",
                        connInterval: opts.sleRxDmaInterval,
                        sleRssi: -90
                    }),
                    setConnInterval: async (slots) => {
                        setIntvCalls.push(slots);
                        return { ok: true, status: { connInterval: slots, sleRssi: -90 } };
                    },
                    dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                    close: async () => {}
                })
            });
            assert.deepStrictEqual(setIntvCalls, [NEAR_DAP_FLASH_SLE_INTERVAL]);
            assert.strictEqual(weakEndpoint.status.connInterval, NEAR_DAP_FLASH_SLE_INTERVAL);
            await weakEndpoint.close();

            // 2) withNearDapFlashEndpoint gates pipelineReady() off when sleRssi < -75 dBm.
            let capturedPipelineReady = null;
            let currentRssi = -50;
            const flashSetIntv = [];
            await withNearDapFlashEndpoint(
                {
                    mode: "sle",
                    port: "COM17",
                    transportFactory: () => ({
                        packetSize: 1024,
                        open: async () => ({
                            localMac: "E2BB006329A6",
                            connInterval: 0x0c,
                            sleRssi: -90
                        }),
                        setConnInterval: async (slots) => {
                            flashSetIntv.push(slots);
                            return { ok: true, status: { connInterval: slots, sleRssi: -90 } };
                        },
                        queryStatus: async () => ({
                            hostReady: true,
                            pipelined: true,
                            txPhy: "4M",
                            baudrate: 2000000,
                            packetSize: 1024,
                            connInterval: 0x0c,
                            sleRssi: currentRssi,
                            features: 1 << 10 // FW_FEAT_SLE_RX_DMA_ACTIVE
                        }),
                        dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                        close: async () => {}
                    }),
                    bridgeFactory: (opts) => {
                        capturedPipelineReady = opts.pipelineReady;
                        return { start: async () => 49154, stop: async () => {} };
                    }
                },
                async (ep) => {
                    assert.deepStrictEqual(flashSetIntv, [NEAR_DAP_FLASH_SLE_INTERVAL]);
                    assert.strictEqual(ep.status.connInterval, NEAR_DAP_FLASH_SLE_INTERVAL);
                    assert.strictEqual(await capturedPipelineReady(), true, "strong RSSI allows flash pipelining");
                    currentRssi = -90;
                    assert.strictEqual(await capturedPipelineReady(), false, "weak RSSI gates flash pipelining off");
                }
            );

            // 3) NearDapTcpBridge captures transport failure in lastError and notifies onError before closing socket.
            const bridgeErrors = [];
            const errBridge = new NearDapTcpBridge({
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
        "P2.1 Linux serial Koffi binding uses intptr_t + de-asserts DTR/RTS, and Flash isolates interval/window/RSSI gate + telemetry",
        async () => {
            const {
                LinuxSerialPort,
                LINUX_TIOCMBIC,
                LINUX_TIOCM_DTR,
                LINUX_TIOCM_RTS,
                getLinuxSerialApi
            } = require("../src/nearDapSerial");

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
            // Verify signature binding on fresh module or real koffi if available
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

            // 3) withNearDapFlashEndpoint RSSI boundary (-74 / -75 / -76 / 0), bypassRssiPipelineGate,
            //    forceSleInterval, negotiatedLimit, freezeAdaptiveRate, and NearDapTcpBridge telemetry
            let currentRssi = -74;
            const freezeCalls = [];
            const ratePolicyCalls = [];
            let createdTransportOpts = null;
            await withNearDapFlashEndpoint(
                {
                    mode: "sle",
                    port: "/dev/ttyUSB1",
                    forceSleInterval: 12,
                    negotiatedLimit: 2,
                    bypassRssiPipelineGate: false,
                    fixedRateTier: 0,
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
                                sleRssi: -85,
                                features: 1 << 10
                            }),
                            setConnInterval: async () => {
                                throw new Error("forceSleInterval must skip weak-RSSI interval relax");
                            },
                            setSleFlashFreeze: async (frozen) => {
                                freezeCalls.push(frozen);
                                return true;
                            },
                            setSleRatePolicy: async (mode, tier) => {
                                ratePolicyCalls.push({ mode, tier });
                                return true;
                            },
                            queryStatus: async () => ({
                                hostReady: true,
                                pipelined: true,
                                txPhy: "4M",
                                baudrate: 2000000,
                                packetSize: 1024,
                                connInterval: 12,
                                sleRssi: currentRssi,
                                features: 1 << 10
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
                    assert.strictEqual(createdTransportOpts.sleInterval, 12);
                    assert.strictEqual(createdTransportOpts.sleRxDmaInterval, 12);
                    assert.strictEqual(ep.requestedInterval, 12);
                    assert.strictEqual(ep.negotiatedLimit, 2);
                    assert.strictEqual(ep.rateFrozen, true);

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

                    // -74, -75, and unknown 0 allow negotiatedLimit=2; -76 drops to 1
                    for (const [rssi, expectedLimit] of [
                        [-74, 2],
                        [-75, 2],
                        [0, 2],
                        [-76, 1]
                    ]) {
                        currentRssi = rssi;
                        const client = await new Promise((resolve, reject) => {
                            const s = net.createConnection({ host: ep.host, port: ep.port }, () => resolve(s));
                            s.once("error", reject);
                        });
                        try {
                            const szRsp = await sendDap(client, Buffer.from([0x00, 0xff]));
                            const offeredDapp = szRsp.length === 9;
                            assert.strictEqual(offeredDapp, expectedLimit > 1, `RSSI ${rssi} offer mismatch`);
                            const cntReq = offeredDapp
                                ? Buffer.from([0x00, 0xfe, 0x44, 0x41, 0x50, 0x50, 0x01])
                                : Buffer.from([0x00, 0xfe]);
                            const cntRsp = await sendDap(client, cntReq);
                            assert.strictEqual(cntRsp[2], expectedLimit, `RSSI ${rssi} packetCount mismatch`);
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
            assert.deepStrictEqual(freezeCalls, [true, false], "Flash freeze enabled on open and restored on close");
            assert.deepStrictEqual(ratePolicyCalls, [
                { mode: "fixed", tier: 0 },
                { mode: "auto", tier: 0 }
            ]);

            // 4) bypassRssiPipelineGate allows -85 dBm only when all other DMA/4M/1.5ms requirements hold
            let capturedReady = null;
            let testConnIntv = 12;
            await withNearDapFlashEndpoint(
                {
                    mode: "sle",
                    port: "/dev/ttyUSB1",
                    forceSleInterval: 12,
                    bypassRssiPipelineGate: true,
                    transportFactory: () => ({
                        packetSize: 1024,
                        open: async () => ({ localMac: "E2BB006329A6", connInterval: 12, sleRssi: -85 }),
                        queryStatus: async () => ({
                            hostReady: true,
                            pipelined: true,
                            txPhy: "4M",
                            baudrate: 2000000,
                            packetSize: 1024,
                            connInterval: testConnIntv,
                            sleRssi: -85,
                            features: 1 << 10
                        }),
                        dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                        close: async () => {}
                    }),
                    bridgeFactory: (opts) => {
                        capturedReady = opts.pipelineReady;
                        return { start: async () => 49155, stop: async () => {} };
                    }
                },
                async () => {
                    assert.strictEqual(await capturedReady(), true, "bypassRssiPipelineGate unlocks -85 dBm at 1.5 ms");
                    testConnIntv = 32;
                    assert.strictEqual(
                        await capturedReady(),
                        false,
                        "bypassRssiPipelineGate still enforces 1.5 ms interval capability check"
                    );
                }
            );
        }
    );

    console.log("Near-DAP backend and TCP bridge tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
