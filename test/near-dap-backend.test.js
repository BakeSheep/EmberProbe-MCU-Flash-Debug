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
const { minimalElf } = require("./helpers/elf-fixture");
const { runBackendContractSuite } = require("./helpers/backend-contract-suite");
const { createDefaultBackendRegistry, BackendRouter } = require("../src/backends");
const { createNearDapBackend } = require("../src/backends/nearDap");
const { NearDapTcpBridge } = require("../src/nearDapTcpBridge");
const {
    NEAR_DAP_FLASH_SLE_INTERVAL,
    NEAR_DAP_FLASH_SPEED_KHZ,
    NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS,
    tcpMinTimeoutMsFor
} = require("../src/nearDapFlash");
const { TCP_REQ_TYPE, TCP_RSP_TYPE, TCP_SIGNATURE, encodeTcpDapPacket } = require("../src/nearDapProtocol");
const { LiveWatchController } = require("../src/services/liveWatchController");
const { SamplingCoordinator } = require("../src/services/samplingCoordinator");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { AgentFlashService } = require("../src/services/agentFlashService");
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
            getConfiguration: () => ({
                get: (key, fallback) => (Object.hasOwn(configMap, key) ? configMap[key] : fallback),
                update: async (key, value) => {
                    configMap[key] = value;
                }
            })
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
        _handleOpenOcdAction: async (action) => ({ handled: action }),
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
    await runBackendContractSuite(
        "near-dap",
        (host, modules) => createNearDapBackend(host, { ...modules, isSerialAvailable: () => true }),
        {
            host: createStubHost(),
            modules: { vscode: createStubVscode({ "nearDap.port": "COM17", "nearDap.mode": "sle" }) },
            sampleEndpoints: [{ transportKind: "serial", path: "COM17", baudRate: 2000000, discoverySource: "serial" }],
            workerFactoryId: "near-dap",
            createMockWorkerSession: (_options, handlers) => ({
                capabilities: { batchedFrames: true, drainOnStop: true, rtt: false, write: true },
                limits: { maxFrequencyHz: 50000, maxClockKhz: 20000 },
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
        "Near-DAP overlay stays idle when port is empty and activates 50 kHz limits when configured",
        async () => {
            const cfg = { "nearDap.port": "" };
            const vscode = createStubVscode(cfg);
            const host = createStubHost();
            const registry = createDefaultBackendRegistry(host, { vscode });
            assert.ok(registry.has("near-dap"));

            let activeOps = [];
            const router = new BackendRouter({
                registry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe"),
                getActiveOperations: () => activeOps
            });

            // Disabled by default -> OpenOCD handles sampling at standard 200 Hz cap.
            assert.strictEqual(router.resolveSamplingBackend({}, []).backend.id, "openocd");
            assert.strictEqual(router.samplingLimits().maxFrequencyHz, 200);
            assert.deepStrictEqual(await router.discoverEndpoints(), []);

            // Configure COM17 -> Near-DAP overlay activates with 50 kHz limit and serial discovery.
            cfg["nearDap.port"] = "COM17";
            cfg["nearDap.mode"] = "sle";
            cfg["nearDap.baudrate"] = 2000000;
            const resolved = router.resolveSamplingBackend({}, [{ name: "v", address: 0x20000000, size: 4 }]);
            if (process.platform === "win32" || process.platform === "linux") {
                assert.strictEqual(resolved.backend.id, "near-dap");
                assert.strictEqual(resolved.isOverlay, true);
                assert.strictEqual(router.samplingLimits().maxFrequencyHz, 50000);
                const endpoints = await router.discoverEndpoints();
                assert.strictEqual(endpoints.length, 1);
                assert.strictEqual(endpoints[0].endpoint, "serial:COM17");
                assert.strictEqual(endpoints[0].baudRate, 2000000);

                // Yields automatically during RTT or debug.
                activeOps = ["rtt"];
                assert.strictEqual(router.resolveSamplingBackend({}, []).backend.id, "openocd");
                activeOps = ["debug"];
                assert.strictEqual(router.resolveSamplingBackend({}, []).backend.id, "openocd");
            }
        }
    );

    await scenario(
        "LiveWatchController batches Near-DAP frames through deliverRawSampleFrames and updates speed control UI",
        async () => {
            const cfg = { "nearDap.port": "COM17", "nearDap.mode": "sle" };
            const vscode = createStubVscode(cfg);
            const archiveRows = [];
            const historyBatches = [];
            let sessionHandlers = null;
            const fakeSession = {
                options: { backendId: "near-dap", backend: "near-dap", port: "COM17" },
                capabilities: { batchedFrames: true, drainOnStop: true, write: true },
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
                    telemetryMetrics: [{ id: "link", label: "Link", value: "SLE 4M MCS10 1.50ms" }]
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

            const registry = createDefaultBackendRegistry(host, { vscode });
            const nearDap = createNearDapBackend(host, { vscode, isSerialAvailable: () => true });
            nearDap.facets.sampling.createSession = (_opts, handlers) => {
                sessionHandlers = handlers;
                return fakeSession;
            };
            const customRegistry = new (require("../src/backends/registry").BackendRegistry)();
            customRegistry.register(registry.get("openocd"));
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

            const fakeDoc = { getElementById: () => null };
            const ctrl = samplingSpeedControl.create({ document: fakeDoc, post() {}, t: (k) => k });
            ctrl.receiveStatus(st);
            assert.strictEqual(ctrl.formatRateText(10000, 160000, true), "Near-DAP | 160.0kb/s | 10000.0Hz");
            const title = samplingSpeedControl.rateTitle(st, 10000, "");
            assert.ok(title.includes("Backend: Near-DAP"));
            assert.ok(title.includes("Link: SLE 4M MCS10 1.50ms"));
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
                // DAP_TransferAbort (0x07) must invoke transferAbort() and NOT emit a TCP response.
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
        "Near-DAP dedicated backend routes boosted Flash across SLE, Wired, and Wi-Fi modes with clean teardown",
        async () => {
            const cfg = {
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
            const registry = new (require("../src/backends/registry").BackendRegistry)();
            registry.register(createDefaultBackendRegistry(host, { vscode }).get("openocd"));
            registry.register(nearDap);
            host._backendRouter = new BackendRouter({
                registry,
                getConfig: () => vscode.workspace.getConfiguration("emberprobe")
            });

            assert.strictEqual(tcpMinTimeoutMsFor("sle", "win32"), NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS);
            assert.strictEqual(tcpMinTimeoutMsFor("wired", "win32"), NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS);
            assert.strictEqual(tcpMinTimeoutMsFor("wifi", "win32"), NEAR_DAP_TCP_WIN32_MIN_TIMEOUT_MS);
            assert.strictEqual(tcpMinTimeoutMsFor("sle", "linux"), 400);
            assert.strictEqual(tcpMinTimeoutMsFor("wired", "linux"), 250);
            assert.strictEqual(tcpMinTimeoutMsFor("wifi", "linux"), 500);

            // 1. SLE mode via sidebar runDownload: boosts to 8000 kHz, lowers SLE interval to 0x0c (1.50 ms), cleans up.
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
            assert.strictEqual(flashCalls[0].cmsisDapTcp.host, "127.0.0.1");
            assert.ok(flashCalls[0].cmsisDapTcp.port > 0);
            assert.strictEqual(flashCalls[0].cmsisDapTcp.minTimeoutMs, tcpMinTimeoutMsFor("sle"));
            assert.strictEqual(flashCalls[0].probeDisplay, "Near-DAP (SLE COM17)");
            assert.strictEqual(openCount, 1);
            assert.strictEqual(closeCount, 1);
            assert.strictEqual(bridgeStopCount, 1);
            assert.strictEqual(recordedFirmware?.connection?.backendId, "near-dap");

            // 2. Wired mode with explicit adapterSpeedKhz override.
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

            // 3. Wi-Fi mode connects directly to TCP host without opening serial transport or local bridge.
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
            assert.strictEqual(flashCalls[2].allowFlashSpeedBoost, true);
            assert.strictEqual(flashCalls[2].allowHighRtt, true);
        }
    );

    await scenario(
        "AgentFlashService authorizes one-time boosted Flash and Flash verification over Near-DAP",
        async () => {
            const root = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-neardap-agent-flash-"));
            try {
                const elf = path.join(root, "fw.elf");
                const elfBytes = minimalElf();
                await fs.writeFile(elf, elfBytes);
                const elfSha256 = crypto.createHash("sha256").update(elfBytes).digest("hex");

                const cfg = { "nearDap.port": "COM17", "nearDap.mode": "sle", "nearDap.sleInterval": 32 };
                const vscode = createStubVscode(cfg);
                const host = createStubHost();
                let transportClosed = 0;
                const nearDap = createNearDapBackend(host, {
                    vscode,
                    isSerialAvailable: () => true,
                    transportFactory: () => ({
                        packetSize: 512,
                        open: async () => ({ localMac: "E2BB006329A6" }),
                        dapExchange: async (req) => Buffer.from([req[0], 0x00]),
                        close: async () => {
                            transportClosed++;
                        }
                    })
                });
                const registry = new (require("../src/backends/registry").BackendRegistry)();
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

                // Near-DAP endpoints are anonymous -> always require one-time confirmation even when fullAccess is true.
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
                    spawnedArgs[0].some(
                        (a) =>
                            a.includes("set ::_ep_flash_khz 8000;") &&
                            a.includes("_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid 1")
                    ),
                    "Agent Near-DAP flash must enable 8000 kHz high-RTT SWD clock boost"
                );
                assert.strictEqual(transportClosed, 1);

                // Flash verification over Near-DAP also requires confirmation and succeeds.
                const verifyAuth = await service.authorize({ elf, elfSha256, operation: "flash.verify" });
                assert.strictEqual(verifyAuth.confirmationRequired, true);
                const verifyRes = await service.execute(
                    { elf, elfSha256, confirmationId: verifyAuth.confirmationId },
                    true
                );
                assert.strictEqual(verifyRes.verified, true);
                assert.strictEqual(transportClosed, 2);

                // Changing Near-DAP port after confirmation rejects execution.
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

    console.log("Near-DAP backend and TCP bridge tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
