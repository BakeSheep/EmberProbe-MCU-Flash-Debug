"use strict";
// The real MainViewProvider constructor with a fake VS Code API: the provider holds every service the composition root
// builds, the services' callbacks reach the provider, and shutdown releases what construction started.
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { createProvider } = require("./helpers/load-provider");
const { createServices } = require("../src/composition");
const { CACHE_KEYS } = require("../src/cacheKeys");

(async () => {
    await scenario("native standalone sampling avoids OpenOCD and preserves its lease", async () => {
        const { provider, vscode, context, dispose } = createProvider();
        const sampling = provider._sampling;
        const statuses = [];
        provider._postConsumerStatuses = (status) => statuses.push(status);
        let nativeFailure = false;
        let exitConfirmed = true;
        const elfSha256 = "verified-elf";
        const fixtureConnection = {
            samplingBackend: "probe-rs",
            nativeExecutable: "native-fixture",
            native: { elfSha256 }
        };
        try {
            provider._elfService.cache = { elf: { sha256: elfSha256 } };
            vscode.workspace.getConfiguration = () => ({
                get: (key, fallback) => ({ backend: "probe-rs", probeRsChip: "STM32H750VB" })[key] ?? fallback
            });
            await context.workspaceState.update(CACHE_KEYS.debugger, "cmsis-dap.cfg");
            provider._resolveOpenOcdPath = async () => assert.fail("native sampling resolved OpenOCD");
            provider._resolveTclPort = async () => assert.fail("native sampling requested a Tcl port");
            provider._probeConnectionService.prepare = async () =>
                assert.fail("native sampling used OpenOCD preflight");
            provider._nativeSamplingService.helperIssue = () => undefined;
            let prepared = 0;
            provider._nativeSamplingService.prepareStandalone = async () => {
                assert.equal(provider._probeCoordinator.anyActive(), true);
                prepared++;
                return fixtureConnection;
            };
            sampling.activeReadPlan = () => [{ name: "counter", address: 0x20000000, size: 4 }];
            sampling.applySamplingPlan = () => {};
            sampling._ManagedOpenOcdSession = class {
                constructor(options, handlers) {
                    this.options = options;
                    this.handlers = handlers;
                    this.capabilities = { write: false, peripherals: false, rtt: false };
                }
                async start() {
                    if (nativeFailure) {
                        this.handlers.onDisconnect(
                            Object.assign(new Error("native startup failed"), { code: "PROBE_RS_CONNECTION_FAILED" })
                        );
                        throw new Error("start request rejected");
                    }
                }
                stats() {
                    return {
                        linkSpeedKhz: 8000,
                        adapterSpeedKhz: 8000,
                        adaptiveSpeed: { state: "tuned", reason: "plateau", baselineKhz: 1000, effectiveKhz: 8000 }
                    };
                }
                setIntervalMs() {}
                setSamplingEnabled(enabled) {
                    this.samplingEnabled = enabled;
                    return enabled;
                }
                async stop() {
                    return exitConfirmed;
                }
            };
            await sampling.start();
            assert.equal(prepared, 1);
            assert.equal(sampling.session.options.nativeExecutable, "native-fixture");
            assert.equal(sampling.status().source, "probe-rs");
            assert.equal(sampling.status().canRead, true);
            assert.equal(sampling.status().canWrite, false);
            assert.equal(sampling.status().haltWrite, false);
            assert.equal(sampling.status().linkSpeedKhz, 8000);
            assert.equal(sampling.status().adapterSpeedKhz, 8000);
            assert.equal(sampling.samplingSpeedState().fixedClock, false);
            assert.equal(sampling.samplingSpeedState().adaptive, true);
            assert.equal(sampling.samplingSpeedState().adaptiveEffectiveKhz, 8000);
            const originalSession = sampling.session;
            sampling._sidebarFrames.push({ scalars: [{ name: "counter", value: 42 }], composites: [] });
            provider._elfService.cache = { elf: { sha256: "rebuilt" } };
            sampling.invalidateRuntimeRam();
            await sampling.refreshSamplingPlan();
            assert.equal(sampling.session, originalSession);
            assert.equal(originalSession.samplingEnabled, false);
            assert.deepEqual(sampling._sidebarFrames, []);
            assert.equal(statuses.at(-1).key, "live.nativeElfMismatch");
            assert.equal(statuses.at(-1).snapshotReady, false);
            await assert.rejects(
                provider._agentOps.withProbe(() => assert.fail("must not read with a different ELF"), {
                    elf: provider._elfService.cache.elf
                }),
                { code: "DEBUG_ELF_SESSION_MISMATCH" }
            );
            provider._elfService.cache = { elf: { sha256: elfSha256 } };
            await sampling.refreshSamplingPlan();
            assert.equal(originalSession.samplingEnabled, true);
            assert.equal(statuses.at(-1).key, "sb.sampling");
            assert.equal(
                await provider._agentOps.withProbe(({ session }) => session, { elf: provider._elfService.cache.elf }),
                originalSession
            );
            await assert.rejects(sampling.setSamplingSpeed({ adaptive: true }), { code: "PROBE_CONFIGURATION_BUSY" });
            const applyPlan = sampling.applySamplingPlan;
            sampling.applySamplingPlan = () => {
                throw new Error("invalid updated plan");
            };
            await assert.rejects(sampling.start(), /invalid updated plan/);
            assert.equal(
                sampling.session.samplingEnabled,
                false,
                "a failed update cannot keep acquiring behind an off switch"
            );
            assert.equal(sampling.status().canRead, false);
            sampling.applySamplingPlan = applyPlan;
            await sampling.stop();
            assert.equal(provider._probeCoordinator.anyActive(), false);
            provider._nativeSamplingService.prepareStandalone = async () => {
                throw new Error("native preflight failed");
            };
            await assert.rejects(sampling.start(), /native preflight failed/);
            assert.equal(provider._probeCoordinator.anyActive(), false);
            assert.equal(sampling.session, null);
            assert.equal(sampling.status().running, false, "a failed start must turn the shared sampling switch off");
            assert.equal(sampling.status().intentEnabled, false);
            assert.match(sampling.status().lastStartError.message, /native preflight failed/);
            provider._nativeSamplingService.prepareStandalone = async () => fixtureConnection;
            nativeFailure = true;
            exitConfirmed = false;
            await assert.rejects(sampling.start(), { code: "PROBE_RS_CONNECTION_FAILED" });
            assert.equal(sampling.status().lastStartError?.code, "PROBE_RS_CONNECTION_FAILED");
            assert.equal(sampling.status().lastDisconnect, undefined);
            assert.equal(sampling.status().running, false);
            assert.equal(sampling.status().canRead, false);
            assert.equal(sampling.status().mode, "exit-unconfirmed");
            assert.equal(provider._probeCoordinator.anyActive(), true, "unconfirmed helper exit retains the lease");
            exitConfirmed = true;
            await sampling.stop();
            assert.equal(provider._probeCoordinator.anyActive(), false);
            nativeFailure = false;
            await sampling.start();
            assert.equal(sampling.status().lastStartError, undefined, "a new start clears the previous startup error");
            await sampling.stop();
        } finally {
            exitConfirmed = true;
            await dispose();
        }
    });
    await scenario("A native paused snapshot is rebound when the verified ELF is selected again", async () => {
        const { provider, dispose } = createProvider();
        const bridge = provider._debugBridge;
        const sampling = provider._sampling;
        const elf = { sha256: "verified-elf" };
        const snapshots = [];
        try {
            provider.debugLaunch.managedServer = {
                options: { samplingBackend: "probe-rs", native: { elfSha256: elf.sha256 } },
                setSamplingEnabled() {},
                async stop() {
                    return true;
                }
            };
            bridge.sessions.set("debug-fixture", { id: "debug-fixture" });
            bridge.paused = true;
            sampling.intent = true;
            provider._postConsumerStatuses = () => {};
            sampling.sidebarSampledList = () => [{ name: "counter", address: 0x20000000, size: 4 }];
            bridge.refreshSnapshot = () => snapshots.push(sampling.activeReadPlan().map((item) => item.name));
            provider._elfService.cache = { elf };
            await sampling.refreshSamplingPlan();
            provider._elfService.cache = null;
            sampling.invalidateRuntimeRam();
            await sampling.refreshSamplingPlan();
            provider._elfService.cache = { elf };
            await sampling.refreshSamplingPlan();
            assert.deepEqual(snapshots, [["counter"], [], ["counter"]]);
        } finally {
            bridge.sessions.clear();
            await dispose();
        }
    });
    await scenario("Reuse sampling for peripherals and never create a temporary peripheral connection", async () => {
        const { provider, dispose } = createProvider();
        let lease;
        try {
            const access = provider._peripheralAccessService;
            assert.strictEqual(access.status().canRead, false);
            await assert.rejects(
                provider._agentOps.withProbe(() => assert.fail("must not connect"), {
                    peripheralAccess: true,
                    allowPausedDebugRead: true
                }),
                { code: "PERIPHERAL_SAMPLING_REQUIRED" }
            );
            assert.strictEqual(provider._probeCoordinator.anyActive(), false);
            const messages = [];
            provider._webviewView = { webview: { postMessage: (message) => messages.push(message) } };
            const session = { setSamplingEnabled() {} };
            provider._probeConnectionService.assertCurrent = (physical) => assert.strictEqual(physical, session);
            provider._sampling.session = session;
            provider._sampling.intent = true;
            lease = provider._probeCoordinator.acquire("liveWatch");
            provider._postConsumerStatuses({});
            assert.strictEqual(messages.findLast((message) => message.type === "peripheralDebugStatus").canRead, true);
            const result = await access.withAccess(() => ({ reused: true }));
            assert.strictEqual(result.access.source, "active-sampling");
            assert.strictEqual(result.reused, true);
            for (const flag of ["closing", "exitUnconfirmed"]) {
                provider._sampling[flag] = true;
                assert.strictEqual(access.status().canRead, false, flag);
                assert.strictEqual(access.status().canWrite, false, flag);
                provider._sampling[flag] = false;
                assert.strictEqual(access.status().canRead, true);
            }
            session.stopped = true;
            assert.strictEqual(access.status().canRead, false, "a stopped Worker cannot provide peripheral access");
            session.stopped = false;
            const generation = access.status().generation;
            provider._sampling.intent = false;
            provider._postConsumerStatuses({});
            const stopped = messages.findLast((message) => message.type === "peripheralDebugStatus");
            assert.strictEqual(stopped.canRead, false);
            assert.strictEqual(stopped.canWrite, false);
            assert.notStrictEqual(stopped.generation, generation);
            await assert.rejects(
                access.withAccess(() => assert.fail("must not access")),
                {
                    code: "PERIPHERAL_SAMPLING_REQUIRED"
                }
            );
            await assert.rejects(
                provider._agentOps.withProbe(() => assert.fail("must not connect"), {
                    peripheralAccess: true
                }),
                { code: "PERIPHERAL_SAMPLING_REQUIRED" }
            );
        } finally {
            provider._sampling.session = null;
            lease?.release();
            await dispose();
        }
    });
    await scenario("Hold every service the composition root builds", async () => {
        const { provider, vscode, context, dispose } = createProvider();
        try {
            const built = createServices(provider, context, { vscode });
            for (const [name, service] of Object.entries(built)) {
                const held = provider[`_${name}`];
                if (service === null) assert.strictEqual(held, null, name);
                else assert.strictEqual(held?.constructor, service.constructor, name);
            }
            assert.notStrictEqual(provider._bridgeRegistry, null, "the context has global storage");
            assert.strictEqual(provider._latestSidebarSamples, provider._liveWatchService.latestSidebarSamples);
            assert.strictEqual(typeof provider.commandHandlers["mcu-vscode.download"], "function");
        } finally {
            await dispose();
        }
    });

    await scenario("Route service callbacks and Agent calls to the provider", async () => {
        const { provider, dispose } = createProvider();
        try {
            const posts = [];
            provider._webviewView = { webview: { postMessage: (message) => posts.push(message) } };
            provider._probeCoordinator.acquire("chipInfo").release();
            assert(posts.some((message) => message.type === "probeOperationStatus"));
            assert(provider._agentService.methods().includes("variables.read"));
            const snapshot = await provider._agentService.call("config.get");
            assert.strictEqual(typeof snapshot, "object");
        } finally {
            await dispose();
        }
    });

    await scenario("Wire peripheral access to the composed bridge and managed debug server", async () => {
        const { provider, dispose } = createProvider();
        const bridge = provider._debugBridge;
        try {
            const access = provider._peripheralAccessService;
            assert.strictEqual(access.debugBridge, bridge);
            assert.strictEqual(access.status().mode, "standalone");
            bridge.sessions.set("selected", { id: "selected" });
            bridge.agentStatus = () => ({ state: "running", epoch: 1, session: bridge.activeSession });
            provider.debugLaunch.managedSessionId = "selected";
            let reads = 0;
            const server = {
                capabilities: { runtimeRead: true },
                peripheralTransaction: async (request) => {
                    assert.deepStrictEqual(request.reads, [{ address: 0x40020000, size: 4 }]);
                    reads++;
                    return { reads: [[1, 2, 3, 4]] };
                }
            };
            provider.debugLaunch.managedServer = server;
            provider._probeConnectionService.assertCurrent = (session) => assert.strictEqual(session, server);
            provider._sampling.runtimeRamPlan = () => {
                throw new Error("SVD accesses must use their register widths");
            };
            const result = await access.withAccess(async (transport) => ({
                bytes: Array.from(await transport.read(0x40020000, 4, 4, "little"))
            }));
            assert.deepStrictEqual(result.bytes, [1, 2, 3, 4]);
            assert.strictEqual(reads, 1);
            assert.strictEqual(result.access.source, "debug-running-openocd");
            server.capabilities.runtimeRead = false;
            await assert.rejects(
                access.withAccess(() => {}),
                { code: "PERIPHERAL_ACCESS_UNSUPPORTED" }
            );
            assert.strictEqual(bridge.peripheralBusy, false);
        } finally {
            provider.debugLaunch.managedServer = null;
            provider.debugLaunch.managedSessionId = null;
            bridge.sessions.clear();
            await dispose();
        }
    });

    await scenario("Refresh both CubeMX paths and keep only the workspace IOC selector in the sidebar", async () => {
        const { provider, dispose } = createProvider();
        try {
            provider._cubemxConfiguration.selectIoc = async () => "workspace.ioc";
            provider._cubemxConfiguration.refresh = async () => "both installations";
            assert.strictEqual(provider.commandHandlers["mcu-vscode.selectCubeMx"], undefined);
            assert.strictEqual(provider.commandHandlers["mcu-vscode.selectCubeMx2"], undefined);
            assert.strictEqual(await provider.commandHandlers["mcu-vscode.selectIoc"](), "workspace.ioc");
            assert.strictEqual(await provider.refreshCubeMxStatus(), "both installations");
        } finally {
            await dispose();
        }
    });

    console.log("Provider construction tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
