"use strict";
const assert = require("assert");
const { rejectsCode } = require("./helpers/assertions");
const { ChipInfoService } = require("../src/services/chipInfoService");
const { createFixture } = require("./helpers/service-fixture");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { resolveProbeConnection } = require("../src/hardware/probeConnection");
const { scenario } = require("./helpers/scenario");
(async () => {
    const fixture = createFixture();
    const { temp, state, cacheKeys, context, vscode } = fixture;
    try {
        await scenario("chip reads discard a result from the previous MCU configuration", async () => {
            for (const reuseSession of [false, true]) {
                let chip = "STM32F407VG";
                const coordinator = new ProbeCoordinator();
                const posts = [];
                let finish;
                const read = () => new Promise((resolve) => (finish = resolve));
                const session = reuseSession ? { readChip: read } : undefined;
                const service = new ChipInfoService({
                    nativeBackend: () => true,
                    nativeSettings: () => chip,
                    nativeSession: () => session,
                    nativeSessionCurrent: () => chip === "STM32F407VG",
                    nativeRead: read,
                    commandContext: () => ({ cwd: temp }),
                    coordinator,
                    onPost: (post) => posts.push(post),
                    t: (key) => key
                });
                const pending = service.read(true);
                chip = "STM32H750VB";
                finish({ targetName: "STM32F407VG" });
                await rejectsCode(pending, "PROBE_CONFIGURATION_CHANGED");
                assert.ok(!posts.some((post) => post.type === "chipInfo" || post.state === "ready"));
                assert.equal(coordinator.anyActive(), false);
            }
        });
        const active = new Set();
        const chipPosts = [];
        let chipDiagnostics = null;
        let targetState = "running";
        const actions = [];
        const chipService = new ChipInfoService({
            vscode: { workspace: { getConfiguration: () => ({ get: () => "openocd" }) } },
            context: { workspaceState: { get: (key) => (key === "debugger" ? "p.cfg" : "t.cfg") } },
            cacheKeys: { debugger: "debugger", mcuCore: "target" },
            chipInfo: {
                readChipInfo: async () => ({ core: "Cortex-M4", targetState }),
                controlTarget: async (_options, action) => {
                    actions.push(action);
                    targetState = action === "pause" ? "halted" : "running";
                    return { state: targetState };
                }
            },
            coordinator: {
                isActive: (name) => active.has(name),
                acquire: (name) => {
                    active.add(name);
                    return { release: () => active.delete(name) };
                }
            },
            t: (key) => key,
            resolveExecutable: async (value) => value,
            commandContext: () => ({ cwd: temp }),
            onPost: (message) => chipPosts.push(message),
            onDiagnostics: (diagnostic) => {
                chipDiagnostics = diagnostic;
            },
            isDebugActive: () => false
        });
        const rttYields = [];
        chipService.yieldRtt = async (operation) => {
            assert.strictEqual(active.has("chipInfo"), false, "RTT yields before the lease is taken");
            rttYields.push(operation);
        };
        const chipResult = await chipService.read();
        await scenario("Custom chip control revalidates the target and rereads it through the same facet", async () => {
            const { BackendRegistry } = require("../src/backends/registry");
            const { BackendRouter } = require("../src/backends/router");
            const registry = new BackendRegistry();
            const coordinator = new ProbeCoordinator();
            const operations = [];
            let deviceId = "board-1",
                target = "core-0",
                halted = false;
            registry.register({
                id: "board",
                displayName: "Board",
                activationMode: "workspace-selected",
                transportKinds: ["virtual"],
                connectionIdentity: (options) => ({
                    target: options.target,
                    deviceId: options.deviceId,
                    transportKind: "virtual"
                }),
                facets: {
                    discovery: { prepareConnection: async () => ({ target, deviceId }) },
                    chipInfo: {
                        read: async (options) => {
                            operations.push(["read", options.deviceId]);
                            assert.strictEqual(coordinator.firstActive(), "chipInfo");
                            return { targetState: halted ? "halted" : "running" };
                        },
                        control: async (options, action) => {
                            assert.strictEqual(coordinator.firstActive(), "chipInfo");
                            operations.push([action, options.deviceId]);
                            halted = true;
                            return { state: "halted" };
                        }
                    }
                }
            });
            const router = new BackendRouter({ registry });
            const service = new ChipInfoService({
                ...chipService,
                coordinator,
                getBackendRouter: () => router,
                yieldRtt: null,
                onPost() {},
                onDiagnostics() {},
                resolveExecutable: () => assert.fail("custom chip operations cannot open OpenOCD")
            });
            assert.strictEqual((await service.read(true)).targetState, "running");
            assert.strictEqual((await service.control("pause", true)).targetState, "halted");
            deviceId = "board-2";
            await rejectsCode(service.control("reset", true), "CHIP_INFO_STALE");
            deviceId = "board-1";
            target = "core-1";
            await rejectsCode(service.control("continue", true), "CHIP_INFO_STALE");
            assert.deepStrictEqual(operations, [
                ["read", "board-1"],
                ["pause", "board-1"],
                ["read", "board-1"]
            ]);
            assert.strictEqual(coordinator.anyActive(), false);
        });
        assert.deepStrictEqual(rttYields, ["chipInfo"]);
        assert.strictEqual(chipResult.core, "Cortex-M4");
        assert.ok(Number.isFinite(Date.parse(chipResult.readAt)));
        assert.strictEqual(chipService.running, false);
        assert.ok(chipPosts.some((message) => message.type === "chipInfo"));
        assert.strictEqual(chipDiagnostics.target, "t.cfg");
        assert.ok(chipDiagnostics.timings.totalMs >= 0);
        // Preflight failures must acknowledge the optimistic sidebar spinner without touching hardware.
        for (const stage of ["missing-target", "probe", "lease", "executable", "connection"]) {
            const posts = [];
            const coordinator = new ProbeCoordinator();
            let discovery = 0;
            let reads = 0;
            const failure = Object.assign(new Error(`${stage} failed`), { code: "PREFLIGHT_FAILED" });
            const service = new ChipInfoService({
                ...chipService,
                context: {
                    workspaceState: { get: (key) => (key === "target" && stage !== "missing-target" ? "t.cfg" : "") }
                },
                coordinator,
                resolveProbe: async () => {
                    discovery++;
                    if (stage === "probe") throw failure;
                    return "p.cfg";
                },
                resolveExecutable: async () => {
                    if (stage === "executable") throw failure;
                    return "openocd";
                },
                prepareConnection: async () => {
                    if (stage === "connection") throw failure;
                    return {};
                },
                chipInfo: {
                    readChipInfo: async () => {
                        reads++;
                        return { core: "Cortex-M4" };
                    }
                },
                onPost: (message) => posts.push(message)
            });
            if (stage === "lease")
                coordinator.acquire = () => {
                    throw failure;
                };
            for (const forAgent of [false, true]) {
                posts.length = 0;
                if (forAgent)
                    await assert.rejects(service.read(true), {
                        code: stage === "missing-target" ? "CONFIG_INCOMPLETE" : "PREFLIGHT_FAILED"
                    });
                else assert.strictEqual(await service.read(), null);
                assert.strictEqual(posts.at(-1).type, "chipInfoStatus");
                assert.strictEqual(posts.at(-1).state, "error", stage);
                assert.strictEqual(coordinator.anyActive(), false, `${stage} releases probe ownership`);
                assert.strictEqual(reads, 0, `${stage} cannot start a hardware read`);
            }
            if (stage === "missing-target") assert.strictEqual(discovery, 0, "validate target before probe discovery");
            // No ELF is configured; correcting the prerequisites must still permit a chip read.
            service.context.workspaceState.get = (key) => (key === "target" ? "t.cfg" : "");
            service.resolveProbe = async () => "p.cfg";
            service.resolveExecutable = async () => "openocd";
            service.prepareConnection = async () => ({});
            service.coordinator = new ProbeCoordinator();
            assert.strictEqual((await service.read()).core, "Cortex-M4");
            assert.strictEqual(service.running, false);
        }
        assert.ok(chipDiagnostics.timings.configMs >= 0);
        assert.ok(chipDiagnostics.timings.preflightMs >= 0);
        assert.ok(chipDiagnostics.timings.openOcdMs >= 0);
        assert.strictEqual((await chipService.control("pause")).targetState, "halted");
        assert.strictEqual((await chipService.control("continue")).targetState, "running");
        assert.strictEqual((await chipService.control("reset")).targetState, "running");
        assert.deepStrictEqual(actions, ["pause", "continue", "reset"]);
        assert.strictEqual(chipService.running, false);
        await rejectsCode(() => chipService.control("bogus"), "CHIP_ACTION_INVALID");
        active.add("download");
        assert.strictEqual(await chipService.read(), null);
        assert.strictEqual(await chipService.control("pause"), null);
        assert.deepStrictEqual(actions, ["pause", "continue", "reset"]);
        assert.ok(chipPosts.some((message) => message.key === "chip.busyDownload"));
        // An Agent gets the refusal as an error it can diagnose instead of a sidebar-only notice.
        await assert.rejects(
            chipService.control("pause", true),
            (error) => error.code === "PROBE_BUSY" && error.details?.activeOperation === "download"
        );
        active.delete("download");
        let attachmentId = "arrival-A";
        chipService.prepareConnection = async () => ({
            selectionIdentity: { kind: "usb", anonymous: true, attachmentId }
        });
        await chipService.read();
        attachmentId = "arrival-B";
        for (const action of ["pause", "continue", "reset"]) {
            assert.strictEqual(await chipService.control(action), null);
            assert.strictEqual(chipPosts.at(-1).diagnostic.code, "CHIP_INFO_STALE");
        }
        assert.strictEqual(
            actions.length,
            3,
            "Replacing an anonymous probe cannot control the previously displayed chip"
        );
        await chipService.read();
        assert.strictEqual((await chipService.control("pause")).targetState, "halted");
        attachmentId = "";
        await chipService.read();
        assert.strictEqual(await chipService.control("reset"), null);
        assert.strictEqual(chipPosts.at(-1).diagnostic.code, "PROBE_IDENTITY_UNVERIFIED");
        assert.strictEqual(actions.length, 4);

        for (const selection of ["configured", "remembered"]) {
            let configuredSerial = "";
            let remembered = { version: 1, probe: "cmsis-dap.cfg", probeSerial: "probe-A" };
            const inventory = {
                available: true,
                devices: ["probe-A", "probe-B"].map((serial) => ({ family: "cmsis-dap", serial, id: serial })),
                notes: []
            };
            const connections = new ProbeConnectionService({
                getConfig: () => ({
                    debugger: "cmsis-dap.cfg",
                    mcu: "stm32f4x.cfg",
                    probeSerial: configuredSerial,
                    transport: "swd",
                    openocdPath: "openocd"
                }),
                getSuccessfulConnection: () => remembered,
                prepareConnection: async (request) => resolveProbeConnection(request, inventory)
            });
            const coordinator = new ProbeCoordinator();
            const posts = [];
            const reads = [];
            const controls = [];
            const service = new ChipInfoService({
                vscode,
                context,
                cacheKeys,
                chipInfo: {
                    readChipInfo: async (_vscode, request) => {
                        reads.push(request);
                        return { core: "Cortex-M4", uid: request.probeSerial, targetState: "running" };
                    },
                    controlTarget: async (request, action) => {
                        controls.push({ request, action });
                        return { state: "halted" };
                    }
                },
                coordinator,
                t: (key) => key,
                resolveExecutable: async (value) => value,
                prepareConnection: (request, interactive) => connections.prepare(request, interactive),
                commandContext: () => ({ cwd: temp }),
                onPost: (message) => posts.push(message),
                onDiagnostics() {},
                isDebugActive: () => false
            });
            state.set(cacheKeys.debugger, "cmsis-dap.cfg");
            state.set(cacheKeys.mcuCore, "stm32f4x.cfg");
            assert.strictEqual((await service.read()).uid, "probe-A");
            assert.strictEqual(service.infoConnection.probeSerial, "probe-A");
            assert.strictEqual((await service.control("pause")).uid, "probe-A");
            assert.strictEqual(controls[0].request.probeSerial, "probe-A", "control uses the compared resolved serial");
            const displayed = service.info;
            const readCount = reads.length;
            if (selection === "configured") configuredSerial = "probe-B";
            else remembered = { ...remembered, probeSerial: "probe-B" };
            for (const action of ["pause", "continue", "reset"]) {
                assert.strictEqual(await service.control(action), null);
                assert.strictEqual(posts.at(-1).key, "chip.readAgain");
                assert.strictEqual(posts.at(-1).diagnostic.code, "CHIP_INFO_STALE");
                assert.strictEqual(service.info, displayed, "stale rejection preserves the displayed identity");
                assert.strictEqual(reads.length, readCount, "stale controls cannot read or operate on probe B");
                assert.strictEqual(controls.length, 1);
                assert.strictEqual(coordinator.isActive("chipInfo"), false);
                coordinator.acquire("agentRead").release();
            }
            assert.strictEqual((await service.read()).uid, "probe-B");
            assert.strictEqual(service.infoConnection.probeSerial, "probe-B");
            assert.strictEqual((await service.control("pause")).uid, "probe-B");
            assert.strictEqual(controls.at(-1).request.probeSerial, "probe-B");
        }

        const unavailableChip = new ChipInfoService({
            vscode: { workspace: { getConfiguration: () => ({ get: () => "openocd" }) } },
            context: { workspaceState: { get: () => "configured.cfg" } },
            cacheKeys: { debugger: "debugger", mcuCore: "target" },
            chipInfo: { readChipInfo: async () => ({}) },
            coordinator: {
                isActive: () => false,
                acquire: () => ({ release: () => {} })
            },
            t: (key) => key,
            resolveExecutable: async () => null,
            commandContext: () => ({ cwd: temp }),
            onPost: () => {},
            onDiagnostics: () => {},
            isDebugActive: () => false
        });
        await rejectsCode(() => unavailableChip.read(true), "OPENOCD_NOT_READY");

        await scenario(
            "Custom backend control uses single controlAndRead session and preserves transition on refresh failure",
            async () => {
                const events = [];
                const posts = [];
                let failRefresh = false;
                const coordinator = new ProbeCoordinator();
                const backend = {
                    id: "mock-direct",
                    connectionIdentity: () => ({
                        backendId: "mock-direct",
                        probe: "mock-direct",
                        probeSerial: "COM17",
                        target: "stm32h7x.cfg",
                        transport: "swd"
                    }),
                    facets: {
                        chipInfo: {
                            read: async () => {
                                events.push("read");
                                return { core: "Cortex-M7", uid: "ABC", targetState: "running" };
                            },
                            control: async () => {
                                events.push("control");
                                assert.fail("control must not be called when controlAndRead is available");
                            },
                            controlAndRead: async (_opts, action, { onTransition, assertCurrent }) => {
                                events.push(`controlAndRead:${action}`);
                                onTransition({ state: "halted" });
                                assertCurrent();
                                if (failRefresh) {
                                    throw Object.assign(new Error("refresh failed"), { code: "NEARDAP_IO" });
                                }
                                return { core: "Cortex-M7", uid: "ABC", targetState: "halted" };
                            }
                        }
                    }
                };
                const router = {
                    requireOperation: (op) => ({ backend, facet: backend.facets.chipInfo, op }),
                    assertOperationCurrent: () => {},
                    activeBackend: () => backend
                };
                const service = new ChipInfoService({
                    vscode: { workspace: { getConfiguration: () => ({ get: () => "" }) } },
                    context: { workspaceState: { get: () => "stm32h7x.cfg" } },
                    cacheKeys: { debugger: "debugger", mcuCore: "target" },
                    chipInfo: { readChipInfo: async () => ({}) },
                    coordinator,
                    t: (key) => key,
                    resolveExecutable: async (value) => value,
                    commandContext: () => ({ cwd: temp }),
                    getBackendRouter: () => router,
                    onPost: (message) => posts.push(message),
                    onDiagnostics() {},
                    isDebugActive: () => false
                });

                assert.strictEqual((await service.read(true)).uid, "ABC");
                events.length = 0;
                const controlled = await service.control("pause", true);
                assert.strictEqual(controlled.targetState, "halted");
                assert.deepStrictEqual(events, ["controlAndRead:pause"]);

                failRefresh = true;
                posts.length = 0;
                const partial = await service.control("pause", true);
                assert.strictEqual(partial.targetState, "halted");
                assert.strictEqual(partial.refreshError.code, "NEARDAP_IO");
                assert.ok(posts.some((m) => m.type === "chipInfo" && m.info.targetState === "halted"));
                assert.strictEqual(coordinator.isActive("chipInfo"), false);
            }
        );

        await scenario(
            "OpenOCD chipInfo facet routes read and control through BackendRouter target overlay with fallback",
            async () => {
                const { BackendRegistry } = require("../src/backends/registry");
                const { BackendRouter } = require("../src/backends/router");
                const { createOpenOcdBackend } = require("../src/backends/openocd");
                const coordinator = new ProbeCoordinator();
                const events = [];
                let useOverlay = true;
                let recorded = null;
                const { CACHE_KEYS } = require("../src/cacheKeys");
                const openocdState = new Map([
                    [CACHE_KEYS.debugger, "cmsis-dap.cfg"],
                    [CACHE_KEYS.mcuCore, "stm32f4x.cfg"]
                ]);
                const stubVscode = {
                    workspace: { getConfiguration: () => ({ get: (_k, f) => f }) }
                };
                const registry = new BackendRegistry();
                const host = {
                    _context: { workspaceState: { get: (k) => openocdState.get(k) } },
                    _t: (k) => k,
                    _resolveOpenOcdPath: async (v) => v,
                    _commandContext: () => ({ cwd: temp }),
                    _probeDriverService: {
                        platform: "win32",
                        reconcileInventory: (inv) => ({ ...inv, reconciled: true })
                    },
                    _probeConnectionService: {
                        resolveProbe: async () => "cmsis-dap.cfg",
                        prepare: async (req) => ({
                            probeSerial: "SER-1",
                            selectionIdentity: { kind: "usb", serial: "SER-1", anonymous: false },
                            ...req
                        }),
                        recordSuccess: async (conn) => {
                            recorded = conn;
                        }
                    },
                    _chipInfoService: {
                        chipInfo: {
                            readChipInfo: async (_v, _opts, onEvent) => {
                                events.push("openocd:read");
                                onEvent?.({ stage: "raw", lines: ["ok"] });
                                return { core: "Cortex-M4", uid: "01020304", targetState: "running" };
                            },
                            controlTarget: async (_opts, action) => {
                                events.push(`openocd:${action}`);
                                return { state: "halted" };
                            }
                        }
                    }
                };
                registry.register(createOpenOcdBackend(host, { vscode: stubVscode }));
                registry.register({
                    id: "test-overlay",
                    displayName: "Test Overlay",
                    activationMode: "auto-overlay",
                    overlayTargets: ["openocd"],
                    transportKinds: ["usb"],
                    facets: {
                        chipInfo: {
                            canHandle: () => false,
                            tryWithPreparedTarget: async (prepared, { task, fallback }) => {
                                if (!useOverlay) return fallback();
                                events.push("overlay:enter");
                                return task({
                                    options: prepared,
                                    memoryAp: 0,
                                    identity: { uid: "AABBCCDD" },
                                    readChipInfo: async () => ({
                                        core: "Cortex-M4",
                                        uid: "AABBCCDD",
                                        targetState: "running"
                                    }),
                                    controlTarget: async (action) => {
                                        events.push(`overlay:${action}`);
                                        return { state: "halted" };
                                    }
                                });
                            }
                        }
                    }
                });
                const router = new BackendRouter({ registry, getConfig: () => ({ get: (_k, f) => f }) });
                host._backendRouter = router;
                const openocdBackend = registry.get("openocd");
                assert.strictEqual(openocdBackend.facets.driver.isSupported(), true);
                assert.strictEqual(openocdBackend.facets.driver.reconcileInventory({ devices: [] }).reconciled, true);

                const service = new ChipInfoService({
                    vscode: stubVscode,
                    context: host._context,
                    cacheKeys,
                    chipInfo: host._chipInfoService.chipInfo,
                    coordinator,
                    t: (k) => k,
                    resolveExecutable: async (v) => v,
                    commandContext: () => ({ cwd: temp }),
                    getBackendRouter: () => router,
                    onPost() {},
                    onDiagnostics() {},
                    isDebugActive: () => false
                });

                const viaOverlay = await service.read(true);
                assert.strictEqual(viaOverlay.uid, "AABBCCDD");
                assert.ok(recorded);
                const controlledOverlay = await service.control("pause", true);
                assert.strictEqual(controlledOverlay.uid, "AABBCCDD");
                assert.deepStrictEqual(events, ["overlay:enter", "overlay:enter", "overlay:pause"]);

                useOverlay = false;
                events.length = 0;
                const viaOpenOcd = await service.read(true);
                assert.strictEqual(viaOpenOcd.uid, "01020304");
                const controlledOpenOcd = await service.control("reset", true);
                assert.strictEqual(controlledOpenOcd.uid, "01020304");
                assert.deepStrictEqual(events, ["openocd:read", "openocd:reset", "openocd:read"]);
            }
        );
    } finally {
        fixture.dispose();
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
