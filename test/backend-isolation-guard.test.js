"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { Linter } = require("eslint");
const backendBoundariesConfig = require("../scripts/backend-boundaries");
const { scenario } = require("./helpers/scenario");
const { render } = require("./helpers/render-webview");
const { getModernWebviewContent } = require("../src/modernView");
const { getLiveWatchContent } = require("../src/liveWatchView");
const { CACHE_KEYS } = require("../src/cacheKeys");
const {
    BackendRouter,
    createDefaultBackendRegistry,
    createBridgedOpenOcdFacets,
    BridgedOpenOcdWrapper,
    DEFAULT_BRIDGED_PROBE
} = require("../src/backends");
const { buildOpenOcdConfigArgs, normalizeCmsisDapTcp, normalizeResetConfig } = require("../src/hardware/openocdLaunch");
const { flashSpeedKhz, buildFlashProgramCommand } = require("../src/hardware/openocdFlash");
const {
    isCmsisDapTcpHeaderError,
    isBenignTcpPeekWouldBlock,
    stripBenignTcpPeekDrainLines,
    diagnoseOpenOcdFailure
} = require("../src/hardware/openocdDiagnostics");
const { deliverRawSampleFrames } = require("../src/services/batchedFrameDelivery");

const ROOT = path.resolve(__dirname, "..");

function makeMockHost(overrides = {}) {
    const store = new Map([
        [CACHE_KEYS.elfPath, "build/app.elf"],
        [CACHE_KEYS.debugger, "stlink.cfg"],
        [CACHE_KEYS.mcuCore, "stm32f4x.cfg"]
    ]);
    const flashCalls = [];
    const recorded = [];
    return {
        store,
        flashCalls,
        recorded,
        _context: { workspaceState: { get: (k, d) => (store.has(k) ? store.get(k) : d) } },
        _t: (key) => key,
        _commandContext: () => ({ cwd: ROOT }),
        _resolveOpenOcdPath: async (p) => p || "openocd",
        _resolveTclPort: async () => 6666,
        _firmwareRecord: { record: (img) => recorded.push(img) },
        _flashService: {
            download: async (_vscode, opts, onProgress) => {
                flashCalls.push(opts);
                onProgress?.({ level: "info", key: "flash.done" });
                return { ok: true, opts };
            }
        },
        _probeConnectionService: {
            prepare: async (req) => ({ ...req, probe: "stlink.cfg" }),
            settingsChanged: () => false
        },
        _openOcdStatusService: { status: { state: "ready" } },
        ...overrides
    };
}

function makeMockVscode(values = {}) {
    const cfg = {
        get: (key, fallback) => (Object.hasOwn(values, key) ? values[key] : fallback)
    };
    return {
        workspace: {
            getConfiguration: () => cfg,
            workspaceFolders: [{ uri: { fsPath: ROOT } }]
        }
    };
}

function createMockBridgedBackend(host, vscode, tracker, policy = {}) {
    const facets = createBridgedOpenOcdFacets(host, {
        vscode,
        backendId: "mock-wireless",
        prepareConnection: async (req) => {
            tracker.prepareCalls++;
            return { deviceId: "wireless:1", host: "127.0.0.1", port: 5511, target: req.target };
        },
        withEndpoint: async (prepared, fn) => {
            tracker.withEndpointCalls++;
            const endpoint = {
                probeSerial: "WL-001",
                host: prepared.host,
                port: prepared.port,
                probeDisplay: "Mock Wireless DAP",
                minTimeoutMs: 8000,
                resetConfig: "none",
                selectionIdentity: { kind: "tcp", endpoint: `${prepared.host}:${prepared.port}`, anonymous: false }
            };
            return fn(endpoint);
        },
        openEndpoint: async (opts) => {
            tracker.openEndpointCalls++;
            return {
                host: "127.0.0.1",
                port: 5512,
                probeDisplay: "Mock Wireless DAP",
                minTimeoutMs: 8000,
                resetConfig: "none",
                close: async () => {
                    tracker.closeEndpointCalls++;
                    if (policy.failEndpointClose) return false;
                    if (policy.throwEndpointClose) throw new Error("close boom");
                    return true;
                }
            };
        },
        buildAuthorizationIdentity: policy.useDefaultIdentity
            ? undefined
            : (req, prepared) => ({
                  backend: "mock-wireless",
                  openocd: req.openocd,
                  probe: req.probe,
                  target: req.target,
                  transport: req.transport,
                  probeSerial: "WL-001",
                  endpoint: `${prepared.host}:${prepared.port}`,
                  adapterSpeedKhz: req.adapterSpeedKhz || 0,
                  anonymous: false
              }),
        flashPolicy: policy.flashPolicy || {
            allowFlashSpeedBoost: true,
            flashSpeedKhz: 8000,
            allowHighRtt: true,
            skipWorkAreaBackup: true,
            resetConfig: "none"
        },
        debugPolicy: policy.debugPolicy || {
            allowFlashSpeedBoost: true,
            flashSpeedKhz: 8000,
            allowHighRtt: true,
            resetConfig: "none"
        },
        rttPolicy: policy.rttPolicy || { resetConfig: "none" },
        ...(policy.OpenOcdDebugController ? { OpenOcdDebugController: policy.OpenOcdDebugController } : {}),
        ...(policy.allocateDebugPorts ? { allocateDebugPorts: policy.allocateDebugPorts } : {}),
        ...(policy.ManagedOpenOcdSession ? { ManagedOpenOcdSession: policy.ManagedOpenOcdSession } : {})
    });
    return {
        id: "mock-wireless",
        displayName: "Mock Wireless DAP",
        descriptionKey: "backend.specificProbesOnly",
        autoDetectDescriptionKey: "sb.autoDetectDesc",
        activationMode: "workspace-selected",
        priority: 80,
        transportKinds: ["tcp", "serial"],
        settingKeys: ["mockWirelessPort"],
        resolveCapabilities: () => ({
            flash: { state: "available" },
            debug: { state: "available" },
            rtt: { state: "available" }
        }),
        connectionIdentity: (conn) => ({
            backendId: "mock-wireless",
            transportKind: "tcp",
            endpoint: conn?.host ? `${conn.host}:${conn.port}` : "127.0.0.1:5511",
            probeSerial: "WL-001",
            target: conn?.target || "stm32f4x.cfg",
            anonymous: false
        }),
        facets: {
            discovery: {
                async listPassiveProbes() {
                    tracker.listPassiveCalls++;
                    return [
                        {
                            id: "mock-wireless:dongle-1",
                            family: "cmsis-dap",
                            icon: "wireless",
                            title: "Wireless Dongle",
                            serial: "WL-001",
                            selectable: true,
                            cardActions: [
                                {
                                    id: "pair",
                                    label: "Pair",
                                    command: "mcu-vscode.mockPair"
                                }
                            ]
                        }
                    ];
                },
                async probeDevices() {
                    tracker.probeDevicesCalls++;
                    return [];
                }
            },
            ...facets
        }
    };
}

(async () => {
    await scenario("Static coupling guard prevents backend-ID leakage into decoupled core and webview files", () => {
        // Strict ceilings (only go down; 0 means completely backend-ID-agnostic).
        const BACKEND_ID_CEILINGS = {
            "src/backends/router.js": 0,
            "src/samplingSession.js": 0,
            "src/services/batchedFrameDelivery.js": 0,
            "src/services/flashCommand.js": 0,
            "src/hardware/openocdLaunch.js": 0,
            "src/hardware/openocdFlash.js": 0,
            "src/hardware/openocdDiagnostics.js": 0,
            "src/openocdRunner.js": 0,
            "src/services/openocdExec.js": 0,
            "src/webview/sidebar/probeCard.js": 0,
            "src/webview/sidebar/openocdCard.js": 0,
            "src/services/chipInfoService.js": 0,
            "src/services/samplingSessionLauncher.js": 0,
            "src/services/liveWatchController.js": 0,
            "src/services/peripheralAccessService.js": 0,
            "src/services/probeConnectionService.js": 0,
            "src/services/connectedProbes.js": 0,
            "src/services/agentFlashService.js": 0,
            "src/services/agentOperations.js": 0,
            "src/services/writeExecution.js": 0,
            "src/services/debugLaunch.js": 0,
            "src/services/rttController.js": 0,
            "src/services/agentRoutes.js": 0,
            "src/services/configurationStore.js": 0,
            "src/composition.js": 0,
            "src/controllers/sidebarRoutes.js": 0,
            "src/extension.js": 0,
            "src/mainViewProvider.js": 0,
            "src/modernView.js": 0,
            "src/webview/sidebar/renderer.js": 0,
            "src/webview/sidebar/configuration.js": 0,
            "src/webview/sidebar/chipView.js": 0,
            "src/webview/sidebar/rtos.js": 0,
            "src/webview/sidebar/writeList.js": 0,
            "src/webview/liveWatch/samplingSpeedControl.js": 0
        };
        const knownBackendIds = /["'](probe-rs|xrdap|near-dap)["']/g;
        const futureBackendIds = /["'](near-dap|wifi-dap)["']/g;
        for (const [relPath, ceiling] of Object.entries(BACKEND_ID_CEILINGS)) {
            const content = fs.readFileSync(path.join(ROOT, relPath), "utf8");
            const matches = content.match(knownBackendIds) || [];
            assert.ok(
                matches.length <= ceiling,
                `${relPath} has ${matches.length} backend-ID literals (${matches.join(", ")}), exceeding ceiling ${ceiling}`
            );
            const futureMatches = content.match(futureBackendIds) || [];
            assert.deepStrictEqual(futureMatches, [], `${relPath} must never hardcode future backend IDs`);
        }
    });

    await scenario("OpenOCD baseline has zero interference when a bridged backend is registered", async () => {
        const host = makeMockHost();
        const vscode = makeMockVscode({ backend: "openocd" });
        const tracker = {
            listPassiveCalls: 0,
            probeDevicesCalls: 0,
            prepareCalls: 0,
            withEndpointCalls: 0,
            openEndpointCalls: 0,
            closeEndpointCalls: 0
        };
        const registry = createDefaultBackendRegistry(host, { vscode });
        registry.register(createMockBridgedBackend(host, vscode, tracker));
        const router = new BackendRouter({
            registry,
            getConfig: () => vscode.workspace.getConfiguration("emberprobe")
        });

        // Passive discovery keeps physical devices authoritative and places inactive display cards in `cards`.
        const usbBase = {
            available: true,
            devices: [{ id: "usb:stlink-1", family: "stlink", serial: "066EFF", selectable: true }]
        };
        const inventory = await router.listPassiveProbes({
            activeBackendId: "openocd",
            systemInventory: usbBase
        });
        assert.strictEqual(inventory.devices.length, 1);
        assert.strictEqual(inventory.devices[0].id, "usb:stlink-1");
        assert.strictEqual(inventory.cards.length, 1);
        assert.strictEqual(inventory.cards[0].id, "mock-wireless:dongle-1");
        assert.strictEqual(inventory.cards[0].backendId, "mock-wireless");
        assert.strictEqual(inventory.cards[0].icon, "wireless");
        assert.strictEqual(tracker.listPassiveCalls, 1);
        assert.strictEqual(tracker.probeDevicesCalls, 0);
        assert.strictEqual(tracker.prepareCalls, 0);
        assert.strictEqual(tracker.withEndpointCalls, 0);
        assert.strictEqual(tracker.openEndpointCalls, 0);

        // Every standard OpenOCD operation stays routed to openocd.
        for (const facet of ["flash", "debug", "rtt", "sampling"]) {
            const resolved = router.resolveFacet(facet, { activeItems: [{ name: "x" }] });
            assert.strictEqual(resolved.backend.id, "openocd", `facet ${facet} must resolve to openocd`);
        }

        // Standard USB OpenOCD launch args and flash command keep default baseline behavior.
        const usbLaunch = {
            scriptsRoot: "/scripts",
            probePath: "interface/stlink.cfg",
            targetPath: "target/stm32f4x.cfg"
        };
        const usbArgs = buildOpenOcdConfigArgs(usbLaunch, "swd", { adapterSpeedKhz: 4000 });
        assert.strictEqual(
            usbArgs.some((arg) => /cmsis-dap tcp|reset_config/.test(arg)),
            false,
            "normal USB OpenOCD args must not emit bridged TCP or reset_config flags"
        );
        assert.strictEqual(flashSpeedKhz({ backendKind: "tcp" }), 0, "TCP flash speed boost must be opt-in");
        assert.strictEqual(
            flashSpeedKhz({ backendKind: "tcp", allowFlashSpeedBoost: true, flashSpeedKhz: 8000 }),
            0,
            "unverified TCP flash speed boost without cmsisDapTcp must be ignored"
        );
        assert.strictEqual(
            flashSpeedKhz({
                probe: "cmsis-dap-tcp.cfg",
                backendKind: "tcp",
                cmsisDapTcp: { host: "127.0.0.1", port: 5511 },
                allowFlashSpeedBoost: true,
                flashSpeedKhz: 8000
            }),
            8000
        );
        const normalProgram = buildFlashProgramCommand("app.elf", 4000);
        assert.ok(normalProgram.includes("[_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid]"));
        const highRttProgram = buildFlashProgramCommand("app.elf", 4000, undefined, { allowHighRtt: true });
        assert.ok(highRttProgram.includes("[_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid 1]"));
    });

    await scenario("Opt-in TCP OpenOCD launch args and Windows peek_socket 10035 diagnostics stay isolated", () => {
        assert.deepStrictEqual(normalizeCmsisDapTcp({ host: "127.0.0.1", port: 5511, minTimeoutMs: 6000 }), {
            host: "127.0.0.1",
            port: 5511,
            minTimeoutMs: 6000
        });
        assert.strictEqual(normalizeCmsisDapTcp(null), null);
        assert.throws(() => normalizeCmsisDapTcp({ host: "bad host!", port: 5511 }));
        assert.throws(() => normalizeCmsisDapTcp({ host: "127.0.0.1", port: 0 }));

        assert.strictEqual(normalizeResetConfig("none"), "none");
        assert.strictEqual(normalizeResetConfig(""), "");
        assert.throws(() => normalizeResetConfig("srst_only"));
        assert.throws(() => normalizeResetConfig("none; shutdown"));

        const bridgedArgs = buildOpenOcdConfigArgs(
            { scriptsRoot: "/scripts", probePath: "interface/cmsis-dap-tcp.cfg", targetPath: "target/stm32f4x.cfg" },
            "swd",
            {
                cmsisDapTcp: { host: "127.0.0.1", port: 5511, minTimeoutMs: 8000 },
                resetConfig: "none"
            }
        );
        assert.ok(bridgedArgs.includes("cmsis-dap tcp host 127.0.0.1"));
        assert.ok(bridgedArgs.includes("cmsis-dap tcp port 5511"));
        assert.ok(bridgedArgs.includes("cmsis-dap tcp min_timeout 8000"));
        assert.ok(bridgedArgs.includes("reset_config none"));

        // Windows peek_socket 10035 drain filter only strips paired drain noise and preserves real errors.
        assert.strictEqual(isCmsisDapTcpHeaderError("Error: CMSIS-DAP: error reading header"), true);
        assert.strictEqual(isBenignTcpPeekWouldBlock("Error on socket 'peek_socket': WSAGetLastError==10035"), true);
        const filtered = stripBenignTcpPeekDrainLines([
            "Info : CMSIS-DAP: SWD supported",
            "Error: CMSIS-DAP: error reading header",
            "Error on socket 'peek_socket': WSAGetLastError==10035",
            "Error: CMSIS-DAP: error reading header",
            "Error: real socket close"
        ]);
        assert.deepStrictEqual(filtered, [
            "Info : CMSIS-DAP: SWD supported",
            "Error: CMSIS-DAP: error reading header",
            "Error: real socket close"
        ]);

        // Pure 10035 failure still diagnoses cleanly as OPENOCD_CONNECTION_TIMEOUT via hadTcpPeekWouldBlock.
        const diag = diagnoseOpenOcdFailure(
            ["Error: CMSIS-DAP: error reading header", "Error on socket 'peek_socket': WSAGetLastError==10035"],
            { backendKind: "tcp", hadTcpPeekWouldBlock: true, probe: "cmsis-dap-tcp.cfg" }
        );
        assert.strictEqual(diag.code, "OPENOCD_CONNECTION_TIMEOUT");
    });

    await scenario(
        "createBridgedOpenOcdFacets covers flash, agent flash/verify, debug, RTT, and wrapper teardown",
        async () => {
            const host = makeMockHost();
            const vscode = makeMockVscode({ backend: "mock-wireless", adapterSpeedKhz: 0 });
            const tracker = {
                listPassiveCalls: 0,
                probeDevicesCalls: 0,
                prepareCalls: 0,
                withEndpointCalls: 0,
                openEndpointCalls: 0,
                closeEndpointCalls: 0
            };
            const innerCalls = [];
            class FakeInner {
                constructor(opts, handlers) {
                    this.options = opts;
                    this.handlers = handlers;
                    this.targetEpoch = 7;
                    this.capabilities = { read: true, write: true, rtt: true };
                    innerCalls.push(this);
                }
                async start() {
                    if (this.options.failStart) throw new Error("openocd start failed");
                    return { gdbPort: 3333, tclPort: 6666 };
                }
                async stop() {
                    if (this.options.failStop) return false;
                    if (this.options.throwStop) throw new Error("stop error");
                    return true;
                }
                stats() {
                    return { actualHz: 100 };
                }
                setWatch(w) {
                    return ["watch", w];
                }
                setSamplingPlan(p) {
                    return ["plan", p];
                }
                setIntervalMs(ms) {
                    return ms;
                }
                setSamplingEnabled(v) {
                    return v;
                }
                setDeliveryHold(v) {
                    return v;
                }
                setPauseReason(v) {
                    return v;
                }
                invalidateTarget(v) {
                    return v;
                }
                readOnce(v) {
                    return v;
                }
                writeAndVerify(v) {
                    return v;
                }
                peripheralTransaction(v) {
                    return v;
                }
                readDescriptor(v) {
                    return v;
                }
                rttControl(v) {
                    return v;
                }
                waitForIdle(ms) {
                    return ms;
                }
                waitForExit(ms) {
                    return ms;
                }
            }
            const backend = createMockBridgedBackend(host, vscode, tracker, {
                OpenOcdDebugController: FakeInner,
                ManagedOpenOcdSession: FakeInner,
                allocateDebugPorts: async (n) => Array.from({ length: n }, (_, i) => 4000 + i)
            });

            // 1. Flash facet: prepareDownload & download.
            const preparedDl = await backend.facets.flash.prepareDownload({
                elfPath: "build/app.elf",
                cwd: ROOT,
                config: vscode.workspace.getConfiguration("emberprobe"),
                assertActive: () => {}
            });
            assert.strictEqual(preparedDl.options.backend, "mock-wireless");
            assert.strictEqual(preparedDl.options.target, "stm32f4x.cfg");

            const missingOpenOcdHost = makeMockHost({ _resolveOpenOcdPath: async () => "" });
            const missingFacets = createBridgedOpenOcdFacets(missingOpenOcdHost, {
                vscode,
                backendId: "mock-wireless",
                prepareConnection: async () => ({}),
                withEndpoint: async (_p, fn) => fn({ host: "127.0.0.1", port: 5511 })
            });
            assert.deepStrictEqual(
                await missingFacets.flash.prepareDownload({
                    elfPath: "a.elf",
                    cwd: ROOT,
                    config: vscode.workspace.getConfiguration("emberprobe")
                }),
                { warnKey: "notice.openocdRequired" }
            );
            await assert.rejects(missingFacets.flash.download({ elf: "a.elf", target: "stm32f4x.cfg" }), {
                code: "OPENOCD_NOT_READY"
            });

            host.store.delete(CACHE_KEYS.mcuCore);
            assert.deepStrictEqual(
                await backend.facets.flash.prepareDownload({
                    elfPath: "a.elf",
                    cwd: ROOT,
                    config: vscode.workspace.getConfiguration("emberprobe")
                }),
                { warnKey: "msg.configIncomplete" }
            );
            await assert.rejects(backend.facets.flash.download({ elf: "" }), { code: "CONFIG_INCOMPLETE" });
            host.store.set(CACHE_KEYS.mcuCore, "stm32f4x.cfg");

            const dlResult = await backend.facets.flash.download(preparedDl.options, () => {});
            assert.strictEqual(dlResult.ok, true);
            assert.strictEqual(host.flashCalls.length, 1);
            assert.strictEqual(host.flashCalls[0].backendKind, "tcp");
            assert.strictEqual(host.flashCalls[0].skipWorkAreaBackup, true);
            assert.strictEqual(host.flashCalls[0].allowFlashSpeedBoost, true);
            assert.strictEqual(host.flashCalls[0].allowHighRtt, true);
            assert.strictEqual(host.flashCalls[0].recordConnectionSuccess, false);
            assert.deepStrictEqual(await host.flashCalls[0].prepare(), {
                probe: DEFAULT_BRIDGED_PROBE,
                probeDisplay: "Mock Wireless DAP",
                transport: "swd",
                cmsisDapTcp: { host: "127.0.0.1", port: 5511, minTimeoutMs: 8000 },
                resetConfig: "none",
                backendKind: "tcp",
                allowFlashSpeedBoost: true,
                flashSpeedKhz: 8000,
                allowHighRtt: true,
                skipWorkAreaBackup: true,
                adapterSpeedKhz: 0,
                recordConnectionSuccess: false,
                selectionIdentity: { kind: "tcp", endpoint: "127.0.0.1:5511", anonymous: false }
            });

            // 2. Agent flash request, identity (custom + default), executeAgentFlash (program + verify).
            const agentReq = await backend.facets.flash.prepareAgentRequest(
                {},
                {
                    configured: { openocdPath: "openocd", mcu: "stm32f4x.cfg", adapterSpeedKhz: 0 },
                    resolveOpenOcd: async (p) => p
                }
            );
            assert.strictEqual(agentReq.backend, "mock-wireless");
            await assert.rejects(
                backend.facets.flash.prepareAgentRequest(
                    {},
                    { configured: { openocdPath: "" }, resolveOpenOcd: async () => "" }
                ),
                { code: "OPENOCD_NOT_FOUND" }
            );
            const customId = await backend.facets.flash.prepareAgentIdentity(agentReq, { backend });
            assert.strictEqual(customId.probeSerial, "WL-001");
            const defaultIdBackend = createMockBridgedBackend(host, vscode, tracker, {
                useDefaultIdentity: true,
                flashPolicy: { skipWorkAreaBackup: false }
            });
            const defaultId = await defaultIdBackend.facets.flash.prepareAgentIdentity(agentReq, {
                backend: defaultIdBackend
            });
            assert.strictEqual(defaultId.endpoint, "127.0.0.1:5511");

            const runProgramCalls = [];
            const bound = {
                authorizedPlan: customId,
                prepared: { host: "127.0.0.1", port: 5511 },
                verifyAuthorizedIdentity: (observed) =>
                    require("../src/flashAuthorization").assertObservedFlashIdentity(customId, observed)
            };
            const programOutcome = await backend.facets.flash.executeAgentFlash({
                ...bound,
                request: agentReq,
                snapshot: "build\\app.elf",
                verify: false,
                resolveLaunch: (exe, probe, target, transport) => ({ executable: exe, probe, target, transport }),
                check: async () => ({ compatible: true, version: "0.12.0" }),
                assertCurrent: () => {},
                run: async (opts) => {
                    const cmds = opts.buildCommands();
                    runProgramCalls.push({ opts, cmds });
                    opts.onLine?.("adapter speed: 8000 kHz");
                    opts.onLine?.("EP_FLASH_STAGE=speed_fallback");
                    return { exitCode: 0, commands: cmds, openocdTail: ["** Verified OK **"] };
                }
            });
            assert.strictEqual(programOutcome.verified, true);
            assert.strictEqual(programOutcome.programming.speedFallback, true);
            assert.strictEqual(runProgramCalls[0].cmds.length, 1, "skipWorkAreaBackup omits work-area-backup command");

            const preserveOutcome = await defaultIdBackend.facets.flash.executeAgentFlash({
                ...bound,
                request: agentReq,
                snapshot: "build/app.elf",
                verify: false,
                resolveLaunch: (exe) => ({ executable: exe }),
                check: async () => ({ compatible: true }),
                assertCurrent: () => {},
                run: async (opts) => {
                    const cmds = opts.buildCommands();
                    assert.strictEqual(cmds.length, 2);
                    assert.ok(cmds[0].includes("-work-area-backup 1"));
                    return { exitCode: 0, commands: cmds, openocdTail: [] };
                }
            });
            assert.strictEqual(preserveOutcome.verified, true);

            const verifyOk = await backend.facets.flash.executeAgentFlash({
                ...bound,
                request: agentReq,
                snapshot: "build/app.elf",
                verify: true,
                resolveLaunch: (exe) => ({ executable: exe }),
                check: async () => ({ compatible: true }),
                assertCurrent: () => {},
                run: async (opts) => {
                    opts.onLine?.("EP_VERIFY OK");
                    return { exitCode: 0, commands: opts.buildCommands(), openocdTail: [] };
                }
            });
            assert.strictEqual(verifyOk.verified, true);

            const verifyFail = await backend.facets.flash.executeAgentFlash({
                ...bound,
                request: agentReq,
                snapshot: "build/app.elf",
                verify: true,
                resolveLaunch: (exe) => ({ executable: exe }),
                check: async () => ({ compatible: true }),
                assertCurrent: () => {},
                run: async (opts) => {
                    opts.onLine?.("EP_VERIFY FAIL mismatch");
                    return { exitCode: 0, commands: opts.buildCommands(), openocdTail: [] };
                }
            });
            assert.strictEqual(verifyFail.verified, false);
            assert.match(verifyFail.detail, /EP_VERIFY FAIL/);

            await assert.rejects(
                backend.facets.flash.executeAgentFlash({
                    ...bound,
                    request: agentReq,
                    snapshot: "build/app.elf",
                    verify: false,
                    resolveLaunch: (exe) => ({ executable: exe }),
                    check: async () => ({ compatible: false, version: "0.9.0" }),
                    assertCurrent: () => {},
                    run: async () => ({})
                }),
                /Incompatible OpenOCD/
            );

            // 3. Debug facet & BridgedOpenOcdWrapper lifecycle + delegation + error teardown.
            assert.strictEqual(backend.facets.debug.resolveProbeConfig(), DEFAULT_BRIDGED_PROBE);
            assert.throws(() => backend.facets.debug.validateConfig({ servertype: "external" }, {}), /external/i);
            assert.deepStrictEqual(backend.facets.debug.validateConfig({ servertype: "openocd" }, { ok: 1 }), {
                ok: 1
            });
            assert.deepStrictEqual(
                backend.facets.debug.resolveLaunch("openocd", "ignored.cfg", "stm32f4x.cfg", "swd", {
                    resolveOpenOcdLaunch: (...args) => args
                }),
                ["openocd", DEFAULT_BRIDGED_PROBE, "stm32f4x.cfg", "swd"]
            );
            const preparedDebug = await backend.facets.debug.prepareConnection({ target: "stm32f4x.cfg" });
            assert.strictEqual(preparedDebug.backendKind, "tcp");
            assert.strictEqual(preparedDebug.recordConnectionSuccess, false);
            assert.deepStrictEqual(await backend.facets.debug.allocatePorts(2, []), [4000, 4001]);
            const decorated = backend.facets.debug.decorateLaunchConfig(
                { request: "launch" },
                { ...preparedDebug, adapterSpeedKhz: 4000 },
                "stm32f4x.cfg"
            );
            assert.strictEqual(decorated.__emberprobeBackendKind, "tcp");
            assert.strictEqual(decorated.__emberprobeExplicitDownloadSpeed, true);

            let disconnectedErr = null;
            const server = backend.facets.debug.createServer(preparedDebug, {
                onDisconnect: (err) => (disconnectedErr = err)
            });
            assert.ok(server instanceof BridgedOpenOcdWrapper);
            const started = await server.start();
            assert.strictEqual(started.gdbPort, 3333);
            assert.strictEqual(server.capabilities.recordConnectionSuccess, false);
            assert.strictEqual(server.targetEpoch, 7);
            assert.deepStrictEqual(server.stats(), { actualHz: 100 });
            assert.deepStrictEqual(server.setWatch(["a"]), ["watch", ["a"]]);
            assert.deepStrictEqual(server.setSamplingPlan({ a: 1 }), ["plan", { a: 1 }]);
            assert.strictEqual(server.setIntervalMs(25), 25);
            assert.strictEqual(server.setSamplingEnabled(true), true);
            assert.strictEqual(server.samplingEnabled, true);
            assert.strictEqual(server.setDeliveryHold(true), true);
            assert.strictEqual(server.setPauseReason("bp"), "bp");
            assert.strictEqual(server.invalidateTarget(true), true);
            assert.strictEqual(server.readOnce("r"), "r");
            assert.strictEqual(server.writeAndVerify("w"), "w");
            assert.strictEqual(server.peripheralTransaction("p"), "p");
            assert.strictEqual(server.readDescriptor("d"), "d");
            assert.strictEqual(server.rttControl("c"), "c");
            assert.strictEqual(server.waitForIdle(100), 100);
            assert.strictEqual(server.waitForExit(200), 200);
            innerCalls.at(-1).handlers.onDisconnect(new Error("dropped"));
            assert.strictEqual(disconnectedErr.message, "dropped");
            assert.strictEqual(await server.stop(), true);

            // Start failure tears down bridge endpoint automatically.
            const closeBefore = tracker.closeEndpointCalls;
            const failServer = backend.facets.debug.createServer({ ...preparedDebug, failStart: true }, {});
            await assert.rejects(failServer.start(), /openocd start failed/);
            assert.strictEqual(tracker.closeEndpointCalls, closeBefore + 1);

            // Stop failure propagates PROBE_EXIT_UNCONFIRMED and preserves unclosed handles for retries.
            const stuckStop = backend.facets.debug.createServer({ ...preparedDebug, failStop: true }, {});
            await stuckStop.start();
            await assert.rejects(stuckStop.stop(), { code: "PROBE_EXIT_UNCONFIRMED" });
            assert.strictEqual(stuckStop.state, "stop-failed");

            const throwStop = backend.facets.debug.createServer({ ...preparedDebug, throwStop: true }, {});
            await throwStop.start();
            await assert.rejects(throwStop.stop(), { code: "PROBE_EXIT_UNCONFIRMED" });
            assert.strictEqual(throwStop.state, "stop-failed");

            const badEndpointBackend = createMockBridgedBackend(host, vscode, tracker, {
                OpenOcdDebugController: FakeInner,
                throwEndpointClose: true
            });
            const badCloseServer = badEndpointBackend.facets.debug.createServer(preparedDebug, {});
            await badCloseServer.start();
            await assert.rejects(badCloseServer.stop(), { code: "PROBE_EXIT_UNCONFIRMED" });
            assert.strictEqual(badCloseServer.state, "stop-failed");

            // 4. RTT facet: transport, prepareOwnSessionOptions, createOwnSession.
            const rttTransport = backend.facets.rtt.createTransport({});
            assert.strictEqual(rttTransport.supportsStallWatchdog, true);
            const rttOpts = await backend.facets.rtt.prepareOwnSessionOptions({});
            assert.strictEqual(rttOpts.backendId, "mock-wireless");
            assert.strictEqual(rttOpts.port, 6666);
            assert.strictEqual(rttOpts.recordConnectionSuccess, false);
            const rttSession = backend.facets.rtt.createOwnSession(rttOpts, {});
            assert.ok(rttSession instanceof BridgedOpenOcdWrapper);
            await rttSession.start();
            assert.strictEqual(await rttSession.stop(), true);

            host.store.delete(CACHE_KEYS.mcuCore);
            await assert.rejects(backend.facets.rtt.prepareOwnSessionOptions({}), { code: "CONFIG_INCOMPLETE" });
            host.store.set(CACHE_KEYS.mcuCore, "stm32f4x.cfg");
            const noOpenOcdRtt = createBridgedOpenOcdFacets(missingOpenOcdHost, {
                vscode,
                backendId: "mock-wireless",
                prepareConnection: async () => ({}),
                withEndpoint: async (_p, fn) => fn({}),
                openEndpoint: async () => ({ host: "127.0.0.1", port: 5512 })
            });
            await assert.rejects(noOpenOcdRtt.rtt.prepareOwnSessionOptions({}), { code: "OPENOCD_NOT_READY" });
        }
    );

    await scenario("batchedFrameDelivery decodes multi-rate chart, archive, history, and sidebar batches", () => {
        const postedChart = [];
        const postedSidebar = [];
        const queuedHistory = [];
        const archived = [];
        const notedTimes = [];
        let configuredCount = 0;

        const entry = {
            watchKey: "chart-1",
            ready: true,
            archiveOnly: false,
            historySignature: "",
            historyScope: "standalone",
            historyClearedAt: 50,
            historyItems: null,
            historyTypes: new Map([
                ["a", "u32"],
                ["b", { type: "f32" }]
            ]),
            archiveNames: new Map([["a", "a [u32]"]]),
            historyIdentities: new Map([["a", "id-a"]]),
            latestSamples: new Map()
        };
        const controller = {
            cachedConsumerTypes: () => ({
                graphs: new Map([
                    [
                        "chart-1",
                        new Map([
                            ["a", "u32"],
                            ["b", "f32"]
                        ])
                    ]
                ]),
                sidebar: new Map([["a", "u32"]])
            }),
            chartConsumers: () => [entry],
            compositeMap: () => new Map(),
            panelRuntimeExpansions: () => null,
            _postWebviewBatch: (e, scalars, comps, t) => postedChart.push({ e, scalars, comps, t }),
            _postSidebarBatch: (scalars, comps, t) => postedSidebar.push({ scalars, comps, t }),
            host: {
                _debugSamplingScope: () => "standalone",
                _scalarWatchList: () => [],
                _latestSidebarSamples: new Map(),
                _writes: { sidebarWriteContext: () => ({ id: "ctx-1" }) },
                _chartHistory: {},
                _historyFeed: {
                    noteSampleTime: (t, e) => notedTimes.push({ t, hasEntry: Boolean(e) }),
                    configure: (target, t) => {
                        configuredCount++;
                        target.historySignature = `sig-${configuredCount}`;
                        target.historyScope = "standalone";
                    },
                    queueAppend: (target, batch, t) => queuedHistory.push({ batch, t })
                },
                _samplingArchive: {
                    appendFrames: (rows, scope) => archived.push({ rows, scope })
                },
                _liveWatchService: {
                    decodeConsumerSamples: (raw, t) => ({
                        scalarSamples: raw.map((s) => ({ name: s.name, value: s.value, t })),
                        compositeSamples: []
                    }),
                    decodeHistorySamples: (_raw, _t, _items, scalars) => scalars
                }
            }
        };

        deliverRawSampleFrames(controller, [], {});
        deliverRawSampleFrames(controller, null, {});
        assert.strictEqual(configuredCount, 0);

        deliverRawSampleFrames(
            controller,
            [
                { t: 40, samples: [{ name: "a", value: 0 }] }, // dropped by clearedAt
                { t: 100, samples: [{ name: "a", value: 1, sidebar: false }] }, // single-sample fast path
                { t: 110, samples: [{ name: "ignored", value: 9, graph: false }] }, // single-sample skipped
                {
                    t: 120,
                    samples: [
                        { name: "a", value: 2 },
                        { name: "b", value: 3.5, sidebar: false },
                        { name: "other", value: 99 }
                    ]
                }
            ],
            { graphNames: ["a", "b"], sidebarNames: ["a"] }
        );

        assert.strictEqual(configuredCount, 1);
        assert.strictEqual(postedChart.length, 1);
        assert.strictEqual(postedChart[0].t, 120);
        assert.strictEqual(queuedHistory.length, 1);
        assert.strictEqual(queuedHistory[0].batch.length, 3);
        assert.strictEqual(archived.length, 1);
        assert.strictEqual(archived[0].rows.length, 2);
        assert.strictEqual(archived[0].rows[0].samples[0].historyIdentity, "id-a");
        assert.strictEqual(archived[0].rows[1].samples[1].name, "b [f32]");
        assert.strictEqual(postedSidebar.length, 1);
        assert.strictEqual(postedSidebar[0].scalars[0].value, 2);
        assert.ok(notedTimes.some((n) => n.t === 120 && !n.hasEntry));
        assert.ok(notedTimes.some((n) => n.t === 120 && n.hasEntry));
    });

    await scenario(
        "Sidebar configuration renders dynamic backend configFields and Live Watch renders generic watchLimitNotice",
        () => {
            const sidebar = render(
                getModernWebviewContent({ elf: "app.elf", debugger: "stlink.cfg", mcu: "stm32f4x.cfg" }, "en")
            );
            try {
                sidebar.send({
                    type: "backendStatus",
                    backend: "mock-wireless",
                    displayName: "Mock Wireless",
                    autoDetectDescriptionKey: "sb.autoDetectDesc",
                    configFields: [
                        {
                            id: "debugger",
                            labelKey: "sb.selectDebugger",
                            value: "",
                            required: false,
                            selectCommand: "mcu-vscode.selectDebugger"
                        },
                        {
                            id: "mcu",
                            labelKey: "sb.selectMcu",
                            value: "stm32h7x.cfg",
                            required: true,
                            selectCommand: "mcu-vscode.selectMcuCore"
                        },
                        {
                            id: "endpoint",
                            label: "Wireless Endpoint",
                            value: "COM7",
                            required: true,
                            selectCommand: "mcu-vscode.selectMockEndpoint"
                        }
                    ],
                    capabilities: {}
                });
                const dynamicBtn = sidebar.document.querySelector('[data-command="mcu-vscode.selectMockEndpoint"]');
                assert.ok(dynamicBtn, "custom backend configField must render a button");
                assert.ok(dynamicBtn.textContent.includes("COM7"));
                dynamicBtn.click();
                assert.strictEqual(sidebar.messages.at(-1).cmd, "mcu-vscode.selectMockEndpoint");
                assert.ok(sidebar.document.getElementById("mcuConfigSummary").textContent.includes("STM32H7x"));
                sidebar.assertHealthy();
            } finally {
                sidebar.close();
            }

            const lw = render(getLiveWatchContent({}, "en"), {});
            try {
                lw.send({
                    type: "watchList",
                    items: Array.from({ length: 10 }, (_, i) => ({
                        name: `v_${i}`,
                        address: 0x20000000 + i * 4,
                        type: "u32",
                        size: 4
                    }))
                });
                lw.send({
                    type: "liveStatus",
                    running: true,
                    backend: "mock-wireless",
                    activeBackend: { id: "mock-wireless", label: "Mock Wireless" },
                    watchLimitNotice: { maxItems: 8, overflowCount: 2, message: "Mock Wireless supports up to 8 items" }
                });
                const card = lw.document.querySelector('#sideNotice [data-notice-id="backend-watch-limit"]');
                assert.ok(card, "generic watchLimitNotice must render in Live Watch sideNotice");
                assert.ok(card.textContent.includes("8 items"));
                lw.send({ type: "liveStatus", running: false, watchLimitNotice: null });
                assert.strictEqual(
                    lw.document.querySelector('#sideNotice [data-notice-id="backend-watch-limit"]'),
                    null
                );
                lw.assertHealthy();
            } finally {
                lw.close();
            }
        }
    );

    await scenario(
        "6C: backends omitting debugger or declaring empty configFields are not blocked, and custom config commands route via BackendRouter",
        async () => {
            const { createSidebarHandler } = require("../src/controllers/sidebarRoutes");
            const { createProvider } = require("./helpers/load-provider");
            // 1. Sidebar configuration with configFields omitting `debugger` and empty debugger value must be complete.
            const sidebar = render(getModernWebviewContent({ elf: "app.elf", debugger: "", mcu: "" }, "en"));
            try {
                sidebar.send({
                    type: "backendStatus",
                    backend: "mock-wireless",
                    displayName: "Mock Wireless",
                    autoDetectDescriptionKey: "sb.autoDetectDesc",
                    usesLegacyHealthChannel: false,
                    hideDebuggerRow: true,
                    configFields: [
                        {
                            id: "mcu",
                            labelKey: "sb.selectMcu",
                            value: "stm32h7x.cfg",
                            required: true,
                            selectCommand: "mcu-vscode.selectMcuCore"
                        },
                        {
                            id: "endpoint",
                            label: "Wireless Endpoint",
                            value: "COM7",
                            required: true,
                            selectCommand: "mcu-vscode.selectMockEndpoint"
                        }
                    ],
                    capabilities: {
                        rtos: { state: "unsupported", reason: "backend.rtos" },
                        targetControl: { state: "unsupported" }
                    }
                });
                assert.strictEqual(
                    sidebar.document.querySelector(".debugger-config-row").hidden,
                    true,
                    "hideDebuggerRow hides the debugger config row"
                );
                assert.strictEqual(
                    sidebar.document.getElementById("mcuConfigSummary").textContent,
                    "STM32H7x",
                    "backend omitting debugger field must not be treated as incomplete"
                );
                // Legacy openocdStatus must be ignored when usesLegacyHealthChannel is false.
                sidebar.send({ type: "openocdStatus", state: "missing", key: "oc.errNotFoundPath" });
                assert.strictEqual(sidebar.document.getElementById("noticeGlobal").hidden, true);
                // Generic backendHealthStatus renders for custom backends.
                sidebar.send({
                    type: "backendHealthStatus",
                    backendId: "mock-wireless",
                    state: "missing",
                    title: "Mock Wireless",
                    message: "Dongle firmware outdated",
                    actions: [{ id: "pair", label: "Pair", primary: true }]
                });
                assert.strictEqual(sidebar.document.getElementById("noticeGlobal").hidden, false);
                assert.ok(sidebar.document.getElementById("noticeGlobal").textContent.includes("Dongle firmware"));
                // Generic chipInfo metadata suppresses target state & controls for arbitrary backends.
                sidebar.send({
                    type: "chipInfo",
                    info: {
                        backend: "mock-wireless",
                        core: "Cortex-M33",
                        deviceId: "0x480",
                        targetName: "MockChip",
                        targetState: "running",
                        omitTargetState: true,
                        targetLabelKey: "chip.configuredModel",
                        titleFallbackField: "deviceId",
                        capabilities: { targetControl: false }
                    }
                });
                assert.strictEqual(sidebar.document.querySelector(".chip-state-stat"), null);
                assert.strictEqual(sidebar.document.querySelector('[data-chip-action="pause"]'), null);
                assert.ok(sidebar.document.querySelector(".chip-hero-sub").textContent.includes("0x480"));
                // Generic noWriteHaltRisk suppresses write-risk warning icons for arbitrary backends.
                sidebar.send({
                    type: "availableVariables",
                    symbols: [
                        { name: "byte_flag", address: 0x20000004, size: 1, watchType: "u8", hasDwarfWriteType: true }
                    ]
                });
                sidebar.send({
                    type: "liveStatus",
                    running: true,
                    canRead: true,
                    canWrite: true,
                    haltWrite: false,
                    noWriteHaltRisk: true,
                    requiresAlignedWordWrite: true,
                    source: "mock-wireless"
                });
                sidebar.document.querySelector("#availableVars .av-write").click();
                assert.strictEqual(
                    sidebar.document.querySelector(".write-row .write-risk"),
                    null,
                    "noWriteHaltRisk suppresses write-risk icons without backend ID check"
                );
                assert.match(
                    sidebar.document.querySelector(".write-row .write-input").title,
                    /aligned 32-bit/i,
                    "requiresAlignedWordWrite applies word-write gating without probe-rs ID check"
                );
                // RTOS view stays disabled for arbitrary backend declaring capabilities.rtos unsupported.
                sidebar.send({
                    type: "rtosDebugStatus",
                    state: "paused",
                    sessionId: "s1",
                    stopEpoch: 1,
                    supported: true
                });
                assert.strictEqual(
                    sidebar.messages.some((m) => m.type === "rtosRefresh"),
                    false
                );
                sidebar.assertHealthy();
            } finally {
                sidebar.close();
            }

            // 2. Empty configFields: [] in MainViewProvider.resolveWebviewView must not trigger auto-detect when ELF is set.
            const { provider, context, vscode, dispose } = createProvider();
            try {
                let configCommandCalled = 0;
                provider._backendRegistry.register({
                    id: "mock-empty-fields",
                    displayName: "Mock Empty",
                    activationMode: "workspace-selected",
                    usesOpenOcdEnvironment: false,
                    usesLegacyHealthChannel: false,
                    transportKinds: ["tcp"],
                    resolveCapabilities: () => ({}),
                    configFields: () => [
                        {
                            id: "optionalNote",
                            label: "Optional",
                            value: "",
                            required: false,
                            selectCommand: "mcu-vscode.mockCustomField"
                        }
                    ],
                    async handleConfigCommand(cmd) {
                        if (cmd === "mcu-vscode.mockCustomField") {
                            configCommandCalled++;
                            return true;
                        }
                        return null;
                    },
                    facets: {}
                });
                vscode.workspace.getConfiguration = () => ({
                    get: (k, f) => (k === "backend" ? "mock-empty-fields" : f)
                });
                vscode.workspace.getWorkspaceFolder = () => null;
                await context.workspaceState.update(CACHE_KEYS.elfPath, "build/app.elf");
                await context.workspaceState.update(CACHE_KEYS.debugger, "");
                await context.workspaceState.update(CACHE_KEYS.mcuCore, "");
                let autoDetected = 0;
                provider.runAutoDetect = async () => {
                    autoDetected++;
                };
                provider._renderWebview = () => Promise.resolve();
                provider.updateView = () => Promise.resolve();
                provider._connectedProbes.stopMonitor = () => {};
                const posted = [];
                const webviewView = {
                    webview: {
                        options: {},
                        postMessage: (m) => posted.push(m),
                        onDidReceiveMessage: () => ({ dispose() {} })
                    },
                    onDidDispose: () => ({ dispose() {} })
                };
                provider.resolveWebviewView(webviewView);
                await new Promise((r) => setTimeout(r, 20));
                assert.strictEqual(
                    autoDetected,
                    0,
                    "backend with zero required configFields and valid ELF must not trigger legacy 3-field autoDetect"
                );
                // 3. Dynamic configField command routes via BackendRouter without registering in MainViewProvider.commandHandlers.
                const handleMessage = createSidebarHandler(provider, webviewView, vscode);
                await handleMessage({ type: "executeCommand", cmd: "mcu-vscode.mockCustomField" });
                assert.strictEqual(configCommandCalled, 1);
                assert.ok(
                    posted.some((m) => m.type === "commandSuccess" && m.cmd === "mcu-vscode.mockCustomField"),
                    "custom backend configField command succeeds via BackendRouter"
                );
            } finally {
                await dispose();
            }
        }
    );

    await scenario(
        "Step 7 full-chain proof: real composition root isolates default OpenOCD from mock wireless backend and runs full reverse lifecycle",
        async () => {
            const os = require("os");
            const { createProvider } = require("./helpers/load-provider");
            const { buildElf32 } = require("./helpers/elf-fixture");
            const { inspectElf } = require("../src/elfFile");
            const { SamplingSession } = require("../src/samplingSession");
            const { createAgentRoutes } = require("../src/services/agentRoutes");
            const { runDownload } = require("../src/services/flashCommand");
            const { createSidebarHandler } = require("../src/controllers/sidebarRoutes");
            const { buildOpenOcdFlashInvocation } = require("../src/hardware/openocdFlashExec");
            const {
                registerWorkerSessionFactory,
                unregisterWorkerSessionFactory
            } = require("../src/backends/workerRegistry");

            const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-step7-"));
            const elfFile = path.join(tempDir, "app.elf");
            fs.writeFileSync(
                elfFile,
                buildElf32({
                    sections: [{ name: ".data", flags: 3, addr: 0x20000000, size: 4 }],
                    symbols: [{ name: "counter", value: 0x20000000, size: 4 }]
                })
            );
            const fakeOpenOcdBin = path.join(tempDir, "bin", process.platform === "win32" ? "openocd.exe" : "openocd");
            fs.mkdirSync(path.dirname(fakeOpenOcdBin), { recursive: true });
            fs.writeFileSync(fakeOpenOcdBin, "", { mode: 0o755 });
            fs.mkdirSync(path.join(tempDir, "share", "openocd", "scripts", "interface"), { recursive: true });
            fs.mkdirSync(path.join(tempDir, "share", "openocd", "scripts", "target"), { recursive: true });
            fs.writeFileSync(path.join(tempDir, "share", "openocd", "scripts", "interface", "cmsis-dap.cfg"), "");
            fs.writeFileSync(path.join(tempDir, "share", "openocd", "scripts", "interface", "cmsis-dap-tcp.cfg"), "");
            fs.writeFileSync(path.join(tempDir, "share", "openocd", "scripts", "target", "stm32f4x.cfg"), "");
            const elfSha256 = (await inspectElf(elfFile)).sha256;
            const workerFixturePath = path.join(ROOT, "test/helpers/worker-routing-fixture.js");
            const { provider, context, vscode, dispose } = createProvider();
            const settings = new Map([
                ["backend", "openocd"],
                ["openocdPath", "openocd"],
                ["transport", "swd"],
                ["probeRsChip", "STM32F407VG"],
                ["experimental.externalGdb.enabled", true],
                ["experimental.externalGdb.target", "127.0.0.1:2331"]
            ]);
            const tracker = {
                listPassiveCalls: 0,
                probeDevicesCalls: 0,
                prepareCalls: 0,
                withEndpointCalls: 0,
                openEndpointCalls: 0,
                closeEndpointCalls: 0,
                configCommandCalls: 0,
                mockFlashExecs: 0,
                mockFlashInvocations: [],
                openocdFlashExecs: 0,
                openocdFlashInvocations: []
            };
            let failBridgeClose = false;
            let currentBridgeSerial = "WL-001";
            let mockPairBlocked = false;

            const fakeUsbDevice = {
                id: "usb:cmsis-dap:USB-001",
                family: "cmsis-dap",
                serial: "USB-001",
                vid: "0d28",
                pid: "0204",
                selectable: true,
                trustedSerial: true,
                defaultConfig: "cmsis-dap.cfg"
            };
            registerWorkerSessionFactory("mock-wireless", () => {
                throw new Error("main-thread factory stub; worker runs via worker-routing-fixture");
            });

            try {
                vscode.workspace.workspaceFolders = [{ uri: { fsPath: tempDir } }];
                vscode.workspace.getWorkspaceFolder = () => ({ uri: { fsPath: tempDir } });
                vscode.workspace.getConfiguration = () => ({
                    get: (k, f) => (settings.has(k) ? settings.get(k) : f),
                    inspect: (k) => (settings.has(k) ? { workspaceValue: settings.get(k) } : undefined),
                    update: async (k, v) => {
                        settings.set(k, v);
                    }
                });
                vscode.debug.startDebugging = async () => true;
                vscode.debug.stopDebugging = async () => true;
                await context.workspaceState.update(CACHE_KEYS.elfPath, elfFile);
                await context.workspaceState.update(CACHE_KEYS.debugger, "cmsis-dap.cfg");
                await context.workspaceState.update(CACHE_KEYS.mcuCore, "stm32f4x.cfg");

                // Stub only the lowest-level hardware/process boundaries.
                provider._resolveOpenOcdPath = async () => fakeOpenOcdBin;
                provider._resolveTclPort = async () => 6666;
                provider._availableOpenOcdScripts = async () => ({
                    targets: ["stm32f4x.cfg"],
                    interfaces: ["cmsis-dap.cfg", "stlink.cfg"]
                });
                provider._connectedProbes._listProbes = async () => ({
                    available: true,
                    devices: [{ ...fakeUsbDevice }]
                });
                provider._probeConnectionService.prepare = async (req) => ({
                    executable: req.executable || "openocd",
                    openocd: req.executable || "openocd",
                    probe: req.probe || "cmsis-dap.cfg",
                    target: req.target || "stm32f4x.cfg",
                    transport: "swd",
                    probeSerial: "USB-001",
                    adapterSpeedKhz: 0,
                    selectionIdentity: {
                        kind: "usb",
                        deviceId: fakeUsbDevice.id,
                        serial: "USB-001",
                        anonymous: false
                    }
                });
                provider._probeConnectionService.resolveProbe = async () => "cmsis-dap.cfg";
                const sampleLaunch = {
                    scriptsRoot: "/scripts",
                    probePath: "interface/cmsis-dap.cfg",
                    targetPath: "target/stm32f4x.cfg"
                };
                provider._flashService.runner.runOpenOcd = async (_vs, opts, onProgress) => {
                    assert.notStrictEqual(opts.elf, elfFile);
                    assert.strictEqual(opts.elfSha256, elfSha256);
                    const isBridged = Boolean(opts.cmsisDapTcp);
                    if (isBridged) tracker.mockFlashExecs++;
                    else {
                        tracker.openocdFlashExecs++;
                        tracker.openocdFlashInvocations.push(
                            buildOpenOcdFlashInvocation({
                                launch: sampleLaunch,
                                snapshot: opts.elf,
                                target: opts.target || "stm32f4x.cfg",
                                transport: opts.transport || "swd",
                                connection: opts,
                                verify: false
                            })
                        );
                    }
                    onProgress?.({ level: "info", key: "flash.done" });
                    return { ok: true, opts };
                };
                // Replace ONLY the child-process runner inside AgentFlashService so real openocd/index.js + bridgedFacets + openocdFlashExec execute!
                provider._agentFlashService.resolveLaunch = (_exe, probe, target) => ({
                    scriptsRoot: "/scripts",
                    probePath: `interface/${probe || "cmsis-dap.cfg"}`,
                    targetPath: `target/${target || "stm32f4x.cfg"}`
                });
                provider._agentFlashService.check = async () => ({
                    compatible: true,
                    executable: "openocd",
                    version: "0.12.0"
                });
                provider._agentFlashService.run = async (opts) => {
                    const launch = provider._agentFlashService.resolveLaunch(opts.executable, opts.probe, opts.target);
                    const commands = opts.buildCommands ? opts.buildCommands("openocd") : [];
                    const args = buildOpenOcdConfigArgs(launch, opts.transport || "swd", opts);
                    if (opts.cmsisDapTcp) {
                        tracker.mockFlashExecs++;
                        tracker.mockFlashInvocations.push({ commands, args });
                    } else {
                        tracker.openocdFlashExecs++;
                        tracker.openocdFlashInvocations.push({ commands, args });
                    }
                    return {
                        exitCode: 0,
                        lines: ["** Programming Finished **", "** Verified OK **"],
                        openocdTail: ["** Programming Finished **", "** Verified OK **"]
                    };
                };

                class FixtureWorker extends SamplingSession {
                    constructor(options, handlers) {
                        super(options, handlers, workerFixturePath);
                    }
                }
                const { OpenOcdDebugController } = require("../src/services/debugServerController");
                class FixtureDebugController extends OpenOcdDebugController {
                    constructor(options, handlers) {
                        super(options, handlers, {
                            resolveLaunch: () => sampleLaunch,
                            createRuntime: (opts, callbacks) => new FixtureWorker(opts, callbacks)
                        });
                    }
                }
                const debug = provider.debugLaunch;
                debug._modules = {
                    ...debug._modules,
                    ensureDebugTools: async () => ({ gdbPath: "fixture-gdb" }),
                    OpenOcdDebugController: FixtureDebugController,
                    allocateDebugPorts: async (count) => Array.from({ length: count }, (_, i) => 43000 + i)
                };
                debug.gdbWarmup = null;
                provider._svdManager.pathForDebug = async () => null;
                const sampling = provider._sampling;
                sampling._ManagedOpenOcdSession = FixtureWorker;
                await context.workspaceState.update(CACHE_KEYS.sidebarWriteList, [{ name: "counter" }]);
                const rtt = provider._rtt;
                rtt._ManagedOpenOcdSession = FixtureWorker;
                vscode.workspace.findFiles = async () => [];
                provider._cubemxConfiguration.detectIoc = async () => null;
                let usbQueries = 0;
                provider._probeConnectionService.detectProbe = async () => {
                    usbQueries++;
                    return { candidates: ["cmsis-dap.cfg"] };
                };
                async function exerciseControllers(owner) {
                    const bridged = owner !== "openocd";
                    try {
                        await sampling.start(undefined, 100, "sidebar", false);
                        assert.ok(provider._probeCoordinator.isActive("liveWatch"));
                        const stats = (await sampling.session.request("stats")).result;
                        assert.strictEqual(stats.factoryUsed, owner);
                        assert.strictEqual(stats.businessBackendId, owner);
                    } finally {
                        await sampling.stop({ discardPending: true });
                    }
                    assert.strictEqual(provider._probeCoordinator.anyActive(), false);
                    try {
                        await rtt._startOwnSession();
                        assert.ok(provider._probeCoordinator.isActive("rtt"));
                        const worker = bridged ? rtt._ownSession._inner : rtt._ownSession;
                        const stats = (await worker.request("stats")).result;
                        assert.strictEqual(stats.factoryUsed, "openocd");
                        assert.strictEqual(stats.businessBackendId, owner);
                    } finally {
                        await rtt._stopOwnSession();
                        rtt._hostSession = null;
                    }
                    assert.strictEqual(provider._probeCoordinator.anyActive(), false);
                    try {
                        const config = await debug.start(undefined, { request: "launch", executable: elfFile }, false);
                        assert.ok(config && config.request === "launch", JSON.stringify(config));
                        assert.ok(provider._probeCoordinator.isActive("debugServer"));
                        const controller = bridged ? debug.managedServer._inner : debug.managedServer;
                        const stats = (await controller.runtime.request("stats")).result;
                        assert.strictEqual(stats.factoryUsed, "openocd");
                        assert.strictEqual(stats.businessBackendId, owner);
                        if (bridged) {
                            failBridgeClose = true;
                            await assert.rejects(debug.stopManagedServer(), { code: "PROBE_EXIT_UNCONFIRMED" });
                            assert.ok(provider._probeCoordinator.isActive("debugServer"));
                        }
                    } finally {
                        failBridgeClose = false;
                        debug.clearStartupWatchdog({ kind: "terminated" });
                        await debug.stopManagedServer();
                    }
                    assert.strictEqual(provider._probeCoordinator.anyActive(), false);
                }

                const mockBridgedFacets = createBridgedOpenOcdFacets(provider, {
                    vscode,
                    backendId: "mock-wireless",
                    prepareConnection: async (req) => {
                        tracker.prepareCalls++;
                        return {
                            deviceId: `wireless:${currentBridgeSerial}`,
                            host: "127.0.0.1",
                            port: 5511,
                            probeSerial: currentBridgeSerial,
                            target: req.target || "stm32f4x.cfg",
                            cwd: tempDir
                        };
                    },
                    withEndpoint: async (prepared, fn) => {
                        tracker.withEndpointCalls++;
                        return fn({
                            host: prepared.host,
                            port: prepared.port,
                            probeSerial: currentBridgeSerial,
                            probeDisplay: "Mock Wireless DAP",
                            minTimeoutMs: 8000,
                            resetConfig: "none",
                            selectionIdentity: {
                                kind: "tcp",
                                endpoint: `${prepared.host}:${prepared.port}`,
                                serial: currentBridgeSerial,
                                anonymous: false
                            }
                        });
                    },
                    openEndpoint: async () => {
                        tracker.openEndpointCalls++;
                        return {
                            host: "127.0.0.1",
                            port: 5512,
                            probeSerial: currentBridgeSerial,
                            probeDisplay: "Mock Wireless DAP",
                            minTimeoutMs: 8000,
                            resetConfig: "none",
                            close: async () => {
                                tracker.closeEndpointCalls++;
                                return !failBridgeClose;
                            }
                        };
                    },
                    executeFlashRun: async () => {
                        tracker.mockFlashExecs++;
                        return { ok: true, verified: true, lines: ["** Programming Finished **"] };
                    },
                    buildAuthorizationIdentity: (req, prepared) => ({
                        backend: "mock-wireless",
                        openocd: req.openocd,
                        probe: req.probe,
                        target: req.target,
                        transport: req.transport,
                        probeSerial: prepared.probeSerial,
                        endpoint: `${prepared.host}:${prepared.port}`,
                        adapterSpeedKhz: req.adapterSpeedKhz || 0,
                        anonymous: false
                    }),
                    flashPolicy: {
                        allowFlashSpeedBoost: true,
                        flashSpeedKhz: 8000,
                        allowHighRtt: true,
                        skipWorkAreaBackup: true,
                        resetConfig: "none"
                    },
                    debugPolicy: {
                        allowFlashSpeedBoost: true,
                        flashSpeedKhz: 8000,
                        allowHighRtt: true,
                        resetConfig: "none"
                    },
                    rttPolicy: { resetConfig: "none" },
                    OpenOcdDebugController: FixtureDebugController,
                    ManagedOpenOcdSession: FixtureWorker
                });

                const mockWirelessBackend = {
                    id: "mock-wireless",
                    displayName: "Mock Wireless DAP",
                    descriptionKey: "backend.specificProbesOnly",
                    autoDetectDescriptionKey: "sb.autoDetectDesc",
                    activationMode: "workspace-selected",
                    usesOpenOcdEnvironment: false,
                    usesLegacyHealthChannel: false,
                    hideDebuggerRow: true,
                    priority: 80,
                    transportKinds: ["tcp", "serial"],
                    settingKeys: ["mockWirelessEndpoint"],
                    resolveCapabilities: () => ({
                        flash: { state: "available" },
                        flashVerify: { state: "available" },
                        debug: mockPairBlocked
                            ? {
                                  state: "blocked",
                                  reason: "backend.helperUnavailable",
                                  action: { label: "Pair Dongle", command: "mcu-vscode.selectMockEndpoint" }
                              }
                            : { state: "available" },
                        attachDebug: { state: "available" },
                        sampling: { state: "available" },
                        rtt: { state: "available" },
                        variables: { state: "available" },
                        variableWrite: { state: "available" },
                        peripherals: { state: "available" },
                        chipInfo: { state: "available" },
                        rtos: { state: "unsupported", reason: "backend.rtos" }
                    }),
                    configFields: () => [
                        {
                            id: "mcu",
                            labelKey: "sb.selectMcu",
                            value: context.workspaceState.get(CACHE_KEYS.mcuCore) || "",
                            required: true,
                            selectCommand: "mcu-vscode.selectMcuCore"
                        },
                        {
                            id: "endpoint",
                            label: "Wireless Endpoint",
                            value: "COM7",
                            required: true,
                            selectCommand: "mcu-vscode.selectMockEndpoint"
                        }
                    ],
                    async handleConfigCommand(cmd) {
                        if (cmd === "mcu-vscode.selectMockEndpoint") {
                            tracker.configCommandCalls++;
                            return true;
                        }
                        return null;
                    },
                    checkHealth: () => ({ state: "ready", title: "Mock Wireless DAP", actions: [] }),
                    connectionIdentity: (conn) => ({
                        backendId: "mock-wireless",
                        transportKind: "tcp",
                        endpoint: conn?.host ? `${conn.host}:${conn.port}` : "127.0.0.1:5511",
                        probeSerial: currentBridgeSerial,
                        target: conn?.target || "stm32f4x.cfg",
                        anonymous: false
                    }),
                    isConnectionCurrent: () => true,
                    facets: {
                        discovery: {
                            async listPassiveProbes() {
                                tracker.listPassiveCalls++;
                                return [
                                    {
                                        id: "mock-wireless:dongle-1",
                                        family: "cmsis-dap",
                                        icon: "wireless",
                                        title: "Wireless Dongle",
                                        serial: "WL-001",
                                        selectable: false,
                                        cardActions: [
                                            { id: "pair", label: "Pair", command: "mcu-vscode.selectMockEndpoint" }
                                        ]
                                    }
                                ];
                            },
                            async probeDevices() {
                                tracker.probeDevicesCalls++;
                                return [];
                            }
                        },
                        sampling: {
                            workerFactoryId: "mock-wireless",
                            limits: () => ({ maxFrequencyHz: 5000, maxClockKhz: 20000 }),
                            async prepareOptions() {
                                tracker.prepareCalls++;
                                return {
                                    backendId: "mock-wireless",
                                    workerFactoryId: "mock-wireless",
                                    isolated: true,
                                    intervalMs: 10
                                };
                            },
                            createSession(opts, handlers) {
                                return new SamplingSession(
                                    { ...opts, backendId: "mock-wireless", workerFactoryId: "mock-wireless" },
                                    handlers,
                                    workerFixturePath
                                );
                            },
                            augmentStatus(status) {
                                status.activeBackend = { id: "mock-wireless", label: "Mock Wireless", showBadge: true };
                                status.noWriteHaltRisk = true;
                                status.telemetryMetrics = [
                                    { id: "rssi", label: "RSSI", value: "-45dBm", inline: true }
                                ];
                                status.watchLimitNotice = { maxItems: 48, overflowCount: 0, message: "Up to 48 items" };
                            }
                        },
                        ...mockBridgedFacets
                    }
                };
                provider._backendRegistry.register(mockWirelessBackend);
                const routes = createAgentRoutes(provider, async () => ({
                    available: true,
                    devices: [{ ...fakeUsbDevice }]
                }));

                // === PHASE 1: Default OpenOCD active -> ZERO active I/O from inactive mock-wireless ===
                await provider._connectedProbes.refresh();
                await provider._connectedProbes.select(fakeUsbDevice.id);
                await provider.runAutoDetect(false);
                assert.strictEqual(usbQueries, 1);
                const inv = await provider._connectedProbes.scan();
                assert.strictEqual(inv.devices.length, 1);
                assert.strictEqual(inv.devices[0].id, fakeUsbDevice.id);
                assert.strictEqual(inv.cards.length, 1);
                assert.strictEqual(inv.cards[0].backendId, "mock-wireless");
                const mcpProbes = await routes["probe.list"]({});
                assert.strictEqual(mcpProbes.devices.length, 1);
                assert.strictEqual(mcpProbes.devices[0].selected, true);

                // Sidebar Flash & Agent Flash under OpenOCD keep -work-area-backup 1 and zero bridged flags.
                await runDownload(provider, vscode);
                const authOpenOcd = await provider._agentFlashService.authorize({ elf: elfFile, elfSha256 });
                await provider._agentFlashService.execute({
                    elf: elfFile,
                    elfSha256,
                    confirmationId: authOpenOcd.confirmationId
                });
                assert.strictEqual(tracker.openocdFlashExecs, 2);
                assert.ok(
                    tracker.openocdFlashInvocations.every(
                        (invItem) =>
                            invItem.commands.some((c) => c.includes("-work-area-backup 1")) &&
                            !invItem.args.some((a) => /cmsis-dap tcp|reset_config/.test(a))
                    ),
                    "default OpenOCD flash must keep -work-area-backup 1 and no bridged TCP flags"
                );
                await exerciseControllers("openocd");
                assert.strictEqual(tracker.probeDevicesCalls, 0);
                assert.strictEqual(tracker.prepareCalls, 0);
                assert.strictEqual(tracker.withEndpointCalls, 0);
                assert.strictEqual(tracker.openEndpointCalls, 0);
                assert.strictEqual(tracker.mockFlashExecs, 0);

                // === PHASE 2: Switch workspace backend to mock-wireless -> full reverse lifecycle ===
                const pendingBeforeSwitch = await provider._agentFlashService.authorize({ elf: elfFile, elfSha256 });
                settings.set("backend", "mock-wireless");
                const genAfterSwitch = provider._backendRouter.currentGeneration();
                assert.ok(genAfterSwitch > 0);
                // Confirmation issued under openocd MUST be invalidated on backend switch.
                await assert.rejects(
                    provider._agentFlashService.execute({
                        elf: elfFile,
                        elfSha256,
                        confirmationId: pendingBeforeSwitch.confirmationId
                    }),
                    { code: "FLASH_CONFIRMATION_INVALID" }
                );
                // XR-DAP auto-overlay (overlayTargets: ["openocd"]) MUST NOT hijack mock-wireless.
                assert.strictEqual(
                    provider._backendRouter.resolveFacet("sampling", { activeItems: [{ name: "x" }] }).backend.id,
                    "mock-wireless"
                );

                const wirelessView = await provider._connectedProbes.refresh();
                assert.ok(wirelessView.devices.some((d) => d.backendId === "mock-wireless"));
                await provider.runAutoDetect(false);
                await exerciseControllers("mock-wireless");
                assert.strictEqual(usbQueries, 1);
                // Bridged Agent Flash succeeds normally with verified bridged TCP policy, then rejects identity change BEFORE executor runs.
                const authWl = await provider._agentFlashService.authorize({ elf: elfFile, elfSha256 });
                await provider._agentFlashService.execute({
                    elf: elfFile,
                    elfSha256,
                    confirmationId: authWl.confirmationId
                });
                assert.strictEqual(tracker.mockFlashExecs, 1);
                assert.ok(
                    tracker.mockFlashInvocations[0].args.some((a) => a.includes("cmsis-dap tcp")) &&
                        tracker.mockFlashInvocations[0].args.some((a) => a.includes("reset_config none")) &&
                        !tracker.mockFlashInvocations[0].commands.some((c) => c.includes("-work-area-backup 1")),
                    "verified bridged flash applies opt-in TCP, reset_config none, and skipWorkAreaBackup policy"
                );

                const authMismatch = await provider._agentFlashService.authorize({ elf: elfFile, elfSha256 });
                currentBridgeSerial = "WL-OTHER-999";
                await assert.rejects(
                    provider._agentFlashService.execute({
                        elf: elfFile,
                        elfSha256,
                        confirmationId: authMismatch.confirmationId
                    }),
                    { code: "FLASH_CONFIRMATION_INVALID" }
                );
                assert.strictEqual(tracker.mockFlashExecs, 1, "identity mismatch must block before executor runs");
                currentBridgeSerial = "WL-001";

                assert.strictEqual(await runDownload(provider, vscode), true);
                assert.strictEqual(tracker.mockFlashExecs, 2);
                assert.strictEqual(tracker.openocdFlashExecs, 2);
                // Sidebar & Live Watch Webviews consume mock-wireless metadata, structured notice actions, and custom config command.
                mockPairBlocked = true;
                const wlStatus = provider._samplingConfiguration.status();
                const sidebar = render(getModernWebviewContent({ elf: "app.elf", ...wlStatus }, "en"));
                try {
                    sidebar.send(wlStatus);
                    assert.strictEqual(sidebar.document.querySelector(".debugger-config-row").hidden, true);
                    const noticeBtn = sidebar.document.querySelector("#noticeConfig .notice-action");
                    assert.ok(noticeBtn && noticeBtn.textContent.includes("Pair Dongle"));
                    noticeBtn.click();
                    assert.strictEqual(sidebar.messages.at(-1).cmd, "mcu-vscode.selectMockEndpoint");
                    const posted = [];
                    const handleMsg = createSidebarHandler(
                        provider,
                        { webview: { postMessage: (m) => posted.push(m) } },
                        vscode
                    );
                    await handleMsg({ type: "executeCommand", cmd: "mcu-vscode.selectMockEndpoint" });
                    assert.strictEqual(tracker.configCommandCalls, 1);
                    sidebar.assertHealthy();
                } finally {
                    sidebar.close();
                }

                // Switch back to openocd and verify clean restoration + probe-rs/external-gdb invariants.
                mockPairBlocked = false;
                settings.set("backend", "openocd");
                assert.strictEqual(provider._backendRouter.activeBackend().id, "openocd");
                settings.set("backend", "probe-rs");
                assert.strictEqual(provider._backendRouter.activeBackend().id, "probe-rs");
                assert.strictEqual(
                    provider._backendRouter.resolveFacet("sampling", { activeItems: [{ name: "x" }] }).backend.id,
                    "probe-rs",
                    "xrdap must not hijack probe-rs"
                );
                assert.strictEqual(provider._backendRouter.resolveExternalBackend()?.id, "external-gdb");
            } finally {
                unregisterWorkerSessionFactory("mock-wireless");
                await dispose();
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
        }
    );

    await scenario(
        "ESLint backend-boundaries AST rule catches coupling patterns, avoids false positives, and rejects obsolete exceptions",
        () => {
            const rule = backendBoundariesConfig.plugins.emberprobe.rules["backend-boundaries"];
            const linter = new Linter();
            const verify = (code, filename = "src/services/exampleCore.js", legacy = {}) =>
                linter.verify(
                    code,
                    [
                        {
                            files: ["**/*.js"],
                            languageOptions: { ecmaVersion: 2022, sourceType: "commonjs" },
                            plugins: { emberprobe: { rules: { "backend-boundaries": rule } } },
                            rules: { "emberprobe/backend-boundaries": ["error", { legacy }] }
                        }
                    ],
                    { filename: path.join(ROOT, filename) }
                );

            const mustReport = [
                ['const id = status.backendId; if(id==="near-dap"){}', "immutable identity alias"],
                ['const {backendId: id} = status; if(id==="near-dap"){}', "destructured identity alias"],
                ['const radio = "near-dap"; if(status.backendId===radio){}', "immutable literal alias"],
                ['const a = state.backend, b=a; const {x}=obj; if(["custom"].includes(b)) {}', "transitive alias"],
                ['if (backend === "near-dap") {}', "unknown backend direct comparison"],
                ['if (status.backendId !== "wifi-dap") {}', "unknown backendId property"],
                ['if (router.activeBackend()?.id === "custom-dap") {}', "activeBackend().id call"],
                ['if ("near-dap" === backend) {}', "reversed unknown backend comparison"],
                ['if ("openocd" !== state.source) {}', "reversed builtin comparison"],
                ['switch (activeBackend) { case "near-dap": break; }', "switch on backend"],
                ['const x = (cond ? a.backend : b.backendId) === "near-dap";', "conditional LHS"],
                ['const y = backend === (cond ? "near-dap" : "wifi-dap");', "conditional RHS"],
                ['const z = status.backend === "near-dap" ? 1 : 2;', "conditional test"],
                ['if (["near-dap", "wifi-dap"].includes(backend)) {}', "array includes"],
                ['if (["near-dap"].indexOf(activeBackendId) >= 0) {}', "array indexOf"],
                ['if (new Set(["near-dap"]).has(providerId)) {}', "Set has"],
                ['const LIST = Object.freeze(["near-dap"]); if (LIST.includes(backend)) {}', "const array includes"],
                ['const SET = new Set(["wifi-dap"]); if (SET.has(status.backend)) {}', "const Set has"],
                ['require("../backends/openocd");', "private adapter dir require"],
                ['require("../backends/nearDap/driver");', "unknown private adapter require"],
                ['require("../xrdapControllerHelper");', "private xrdap helper require"],
                ['require("../probeRsSession");', "private probe-rs session require"],
                ['require("./xrdapTargetSession");', "private xrdap service require in core"],
                ["new ManagedOpenOcdSession(opts);", "direct ManagedOpenOcdSession construction"],
                ["new this._OpenOcdDebugController(opts);", "member OpenOcdDebugController construction"],
                ["new ProbeRsSamplingSession(opts);", "direct ProbeRsSamplingSession construction"],
                ["new XrDapSamplingSession(opts);", "direct XrDapSamplingSession construction"],
                ["new OpenOcdRttTransport(opts);", "direct OpenOcdRttTransport construction"]
            ];
            for (const [snippet, label] of mustReport) {
                const messages = verify(snippet);
                assert.ok(
                    messages.some((m) => m.messageId === "coupled"),
                    `Expected coupled violation for ${label}: ${snippet}`
                );
            }

            const mustAllow = [
                ['const id=status.backendId; function f(id){if(id==="custom-mock-dap") {}}', "shadowed identity"],
                [
                    'const list=["custom-mock-dap"]; function f(list){if(list.includes(status.backendId)) {}}',
                    "shadowed collection"
                ],
                ['const id = card.id; if(id==="custom-mock-dap") {}', "device id"],
                ['const a=b,b=a; if(a==="custom-mock-dap") {}', "cyclic alias"],
                ['if (typeof snapshot?.backend === "string") {}', "typeof member backend"],
                ['if (typeof m.activeBackend === "object") {}', "typeof activeBackend"],
                ['if (typeof backendId !== "undefined") {}', "typeof backendId"],
                ['if (backend === "" || status.backend !== "") {}', "empty string checks"],
                ['if (servertype !== "openocd" || config.servertype === "openocd") {}', "DAP servertype protocol"],
                ['if (config.servertype === "external") {}', "DAP external protocol"],
                ['require("../backends");', "public backends index"],
                ['require("../backends/contract");', "public contract"],
                ['require("../backends/router");', "public router"],
                ['require("../backends/registry");', "public registry"],
                ['require("../backends/workerRegistry");', "public workerRegistry"],
                ['if (status.state === "ready" || key === "backend" || mode === "debug") {}', "non-backend literals"]
            ];
            for (const [snippet, label] of mustAllow) {
                const messages = verify(snippet);
                assert.deepStrictEqual(messages, [], `Unexpected violation for ${label}: ${snippet}`);
            }

            // Composition root may wire internal services, while core services may not.
            assert.deepStrictEqual(verify('require("./xrdapTargetSession");', "src/composition.js"), []);

            // Matching legacy exception suppresses once; unused exception fails with obsolete.
            assert.deepStrictEqual(
                verify('if (backend === "openocd") {}', "src/services/exampleCore.js", {
                    "src/services/exampleCore.js": [{ expression: 'backend === "openocd"', reason: "temp" }]
                }),
                []
            );
            const stale = verify("const ok = true;", "src/services/exampleCore.js", {
                "src/services/exampleCore.js": [{ expression: 'backend === "openocd"', reason: "stale" }]
            });
            assert.strictEqual(stale.length, 1);
            assert.strictEqual(stale[0].messageId, "obsolete");

            // Every registered legacy file must exist, not be ignored, and declare non-empty reasons.
            const { legacyExceptions, adapterInternalFiles } = rule.meta.docs;
            const internalSet = new Set(adapterInternalFiles);
            for (const [relFile, entries] of Object.entries(legacyExceptions)) {
                assert.ok(fs.existsSync(path.join(ROOT, relFile)), `Legacy exception file missing: ${relFile}`);
                assert.ok(!internalSet.has(relFile), `Legacy exception overlaps adapter internal file: ${relFile}`);
                assert.ok(Array.isArray(entries) && entries.length > 0, `Empty legacy entry list for ${relFile}`);
                for (const entry of entries) {
                    assert.ok(entry.expression && entry.reason, `Legacy exception needs expression+reason: ${relFile}`);
                }
            }
        }
    );

    console.log("Backend isolation guard, bridged OpenOCD facets, and batched frame delivery tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
