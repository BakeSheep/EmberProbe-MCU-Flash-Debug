"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { SamplingConfiguration } = require("../src/services/samplingConfiguration");
const { BackendRegistry } = require("../src/backends/registry");
const { BackendRouter } = require("../src/backends/router");
const { createOpenOcdBackend } = require("../src/backends/openocd");
const { createProbeRsBackend } = require("../src/backends/probeRs");
const { createXrDapBackend } = require("../src/backends/xrdap");
const { createNearDapBackend } = require("../src/backends/nearDap");
const { t } = require("../src/i18n");
const { CACHE_KEYS } = require("../src/cacheKeys");
const { createFixture } = require("./helpers/service-fixture");
const { buildElf32 } = require("./helpers/elf-fixture");
const { FakeClock } = require("./helpers/fake-clock");
const { scenario } = require("./helpers/scenario");

async function main() {
    const fixture = createFixture();
    require("../src/services/frontendSettings").bindFrontendSettings(fixture.vscode, fixture.context.workspaceState);
    const rawConfig = fixture.vscode.workspace.getConfiguration;
    fixture.vscode.workspace.getConfiguration = () => ({
        ...rawConfig(),
        inspect: (key) => ({ workspaceValue: fixture.settings.get(key) })
    });
    const chips = [
        { name: "STM32C593RGT6", family: "STM32C593", core: "armv8m" },
        { name: "STM32F407VGTx", family: "STM32F4", core: "armv7em" }
    ];
    let busy = false;
    let changed = 0;
    let pick;
    fixture.vscode.window = { showQuickPick: (...args) => pick(...args) };
    const host = {
        _context: fixture.context,
        _probeCoordinator: { anyActive: () => busy },
        _assertConnectionEditable() {
            if (busy) throw new Error("busy");
        },
        _commandContext: () => ({ cwd: fixture.temp }),
        _t: (key) => key,
        _nativeSamplingService: { listChips: async () => chips },
        updateView: async () => {
            changed++;
        }
    };
    const controller = new SamplingConfiguration({ host, vscode: fixture.vscode });
    fixture.state.set(fixture.cacheKeys.mcuCore, "stm32f4x.cfg");
    fixture.state.set(fixture.cacheKeys.elfPath, fixture.elf);
    try {
        await scenario("backend choices retain shared ELF and OpenOCD target", async () => {
            pick = async (options) => {
                assert.equal(options.length, 2);
                assert.equal(options[0].picked, true);
                return options[1];
            };
            assert.equal(await controller.selectBackend(), true);
            assert.equal(fixture.state.get(CACHE_KEYS.backend), "probe-rs");
            assert.equal(changed, 1);
            pick = async () => undefined;
            assert.equal(await controller.selectBackend(), null);
            assert.equal(changed, 1);
            assert.equal(fixture.state.get(fixture.cacheKeys.mcuCore), "stm32f4x.cfg");
            assert.equal(fixture.state.get(fixture.cacheKeys.elfPath), fixture.elf);
        });
        await scenario("backend switches never write workspace settings and respect explicit overrides", async () => {
            const original = fixture.vscode.workspace.getConfiguration;
            fixture.vscode.workspace.getConfiguration = () => ({
                ...original(),
                update: async () => assert.fail("backend picker wrote settings.json")
            });
            try {
                assert.equal(fixture.settings.has("backend"), false);
                for (const backend of ["openocd", "probe-rs"]) {
                    await controller.selectBackend(backend);
                    assert.equal(controller.status().backend, backend);
                }
                fixture.settings.set("backend", "openocd");
                await assert.rejects(controller.selectBackend("probe-rs"), { code: "PROBE_CONFIGURATION_CHANGED" });
                assert.equal(fixture.settings.get("backend"), "openocd");
            } finally {
                fixture.settings.delete("backend");
                fixture.vscode.workspace.getConfiguration = original;
            }
        });
        await scenario("searchable chip choices keep the current chip first and save only its name", async () => {
            fixture.state.set("mcu.preference.probeRsChip", chips[1].name);
            pick = async (options, settings) => {
                assert.equal(settings.matchOnDescription, true);
                assert.equal(settings.matchOnDetail, true);
                assert.equal(options[0].label, chips[1].name);
                assert.equal(options[0].picked, true);
                return options.find((option) => option.label === chips[0].name);
            };
            assert.equal(await controller.selectChip(), true);
            assert.equal(fixture.state.get("mcu.preference.probeRsChip"), chips[0].name);
            assert.equal(fixture.state.get(CACHE_KEYS.backend), "probe-rs");
            assert.equal(fixture.state.get(fixture.cacheKeys.mcuCore), "stm32f4x.cfg");
            pick = async () => undefined;
            assert.equal(await controller.selectChip(), null);
        });
        await scenario("settings changes wait for probe release and unsupported actions report a recovery", () => {
            assert.equal(controller.status().backend, "probe-rs");
            controller.assertAvailable("flash");
            fixture.settings.set("probeRsChip", "nRF52840_xxAA");
            controller.assertAvailable("flash");
            assert.throws(() => controller.assertAvailable("dataBreakpoints"), {
                code: "BACKEND_UNSUPPORTED",
                i18nKey: "backend.dataBreakpoints",
                details: {
                    feature: "dataBreakpoints",
                    state: "unsupported",
                    reason: "backend.dataBreakpoints",
                    action: "switchToOpenOcd",
                    backend: "probe-rs"
                }
            });
            busy = true;
            fixture.settings.set("backend", "openocd");
            assert.equal(controller.status().pending, true);
            assert.throws(() => controller.assertAvailable("sampling"), { code: "PROBE_CONFIGURATION_BUSY" });
            busy = false;
            assert.equal(controller.status().backend, "openocd");
            controller.assertAvailable("flash");
            fixture.settings.set("backend", "probe-rs");
        });
        await scenario("Returning to the original backend does not restore issued confirmations", () => {
            const issued = new Map([["write", 1]]);
            assert.equal(controller.status().backend, "probe-rs");
            const original = host._writeAuthorization;
            host._writeAuthorization = { confirmations: issued };
            const generation = controller.currentGeneration();
            try {
                busy = true;
                fixture.settings.set("backend", "openocd");
                assert.deepStrictEqual(controller.status().capabilities.variables, {
                    state: "blocked",
                    backend: "probe-rs",
                    reason: "backend.switchPending",
                    action: "stopProbeSession"
                });
                assert.equal(issued.size, 0);
                fixture.settings.set("backend", "probe-rs");
                assert.throws(() => controller.assertGeneration(generation, "variables"), {
                    code: "PROBE_CONFIGURATION_CHANGED"
                });
            } finally {
                busy = false;
                host._writeAuthorization = original;
            }
        });
        await scenario(
            "Native Flash availability requires a chip and SWD, and accepts any probe-rs MCU or custom YAML",
            () => {
                fixture.settings.set("probeRsChip", "");
                assert.throws(() => controller.assertAvailable("flash"), { i18nKey: "native.chipRequired" });
                fixture.settings.set("probeRsChip", "STM32H750VBTx");
                controller.assertAvailable("flash");
                fixture.settings.set("transport", "jtag");
                assert.throws(() => controller.assertAvailable("flash"), { i18nKey: "backend.flashSwd" });
                fixture.settings.set("transport", "swd");
                fixture.settings.set("probeRsChip", "STM32G431CBUx");
                controller.assertAvailable("flash");
                fixture.settings.set("probeRsTargetDescription", "custom.yaml");
                controller.assertAvailable("flash");
                fixture.settings.delete("probeRsTargetDescription");
                controller.assertAvailable("flash");
            }
        );
        await scenario("busy sessions and settings changed during a picker cannot save stale selections", async () => {
            busy = true;
            await assert.rejects(controller.selectChip(), /busy/);
            await assert.rejects(controller.selectBackend(), /busy/);
            busy = false;
            const dynamicConfiguration = fixture.vscode.workspace.getConfiguration;
            fixture.vscode.workspace.getConfiguration = () => {
                const snapshot = new Map(fixture.settings);
                return {
                    get: (key, fallback) => (snapshot.has(key) ? snapshot.get(key) : fallback),
                    update: async () => assert.fail("stale picker saved settings")
                };
            };
            pick = async (options) => {
                busy = true;
                return options[0];
            };
            await assert.rejects(controller.selectChip(), /busy/);
            busy = false;
            pick = async (options) => {
                busy = true;
                return options[0];
            };
            await assert.rejects(controller.selectBackend(), /busy/);
            busy = false;
            pick = async (options) => {
                fixture.settings.set("probeRsTargetDescription", "changed.yaml");
                return options[0];
            };
            assert.equal(await controller.selectChip(), null);
            pick = async (options) => {
                fixture.settings.set("backend", "openocd");
                return options[1];
            };
            assert.equal(await controller.selectBackend(), null);
            fixture.vscode.workspace.getConfiguration = dynamicConfiguration;
            host._nativeSamplingService.listChips = async () => {
                throw new Error("catalog unavailable");
            };
            await assert.rejects(controller.selectChip(), /catalog unavailable/);
        });
        await scenario(
            "Auto-fill a unique CubeMX target and preserve newer or manually selected settings",
            async () => {
                const project = path.join(fixture.temp, "hardware.ioc");
                const iocKey = fixture.cacheKeys.iocPath;
                const target = {
                    name: "STM32H750VB",
                    family: "STM32H7 Series",
                    core: "armv7em",
                    packageVariants: ["STM32H750VBTx"]
                };
                fs.writeFileSync(project, "Mcu.CPN=STM32H750VBT6");
                fixture.settings.set("backend", "probe-rs");
                fixture.state.delete("mcu.preference.probeRsChip");
                fixture.settings.delete("probeRsChip");
                fixture.state.set(iocKey, project);
                host._context = fixture.context;
                host._cubemxConfiguration = {
                    detectIoc: async ({ preferSelected }) => {
                        assert.strictEqual(preferSelected, true);
                        return fixture.state.get(iocKey) || "";
                    }
                };
                let catalog = [target];
                let notice;
                const listChips = async () => catalog;
                host._nativeSamplingService.listChips = listChips;
                host._notices = {
                    notify: (area, id, payload) => {
                        assert.strictEqual(area, "config");
                        assert.strictEqual(id, "mcu-vscode.autoDetect");
                        notice = payload;
                    },
                    clear: () => (notice = undefined)
                };
                controller.assertAvailable("autoDetect");
                busy = true;
                assert.strictEqual(await controller.detectChip(false), null);
                await assert.rejects(controller.detectChip(true), /busy/);
                busy = false;
                const updatesBeforeDetection = changed;
                assert.strictEqual(await controller.detectChip(false), true);
                assert.strictEqual(fixture.state.get("mcu.preference.probeRsChip"), target.name);
                assert.strictEqual(notice, undefined);
                assert.strictEqual(await controller.detectChip(true), true);
                assert.strictEqual(notice.key, "native.detectedChip");
                assert.strictEqual(changed, updatesBeforeDetection + 1, "re-detecting the same target skips the write");

                for (const competitor of [
                    { ...target, name: "second-target" },
                    { ...target, packageVariants: ["different-package"] }
                ]) {
                    catalog = [target, competitor];
                    assert.strictEqual(await controller.detectChip(false), null);
                    assert.strictEqual(await controller.detectChip(true), null);
                    assert.strictEqual(notice.key, "native.detectAmbiguousChip");
                    assert.strictEqual(notice.actions[0].command, "mcu-vscode.selectProbeRsChip");
                    assert.strictEqual(changed, updatesBeforeDetection + 1);
                }
                catalog = [target];
                pick = async ([option]) => option;
                assert.strictEqual(await controller.selectChip(), true);
                assert.strictEqual(notice, undefined, "a manual choice clears the previous detection result");

                catalog = [];
                assert.strictEqual(await controller.detectChip(true), null);
                assert.strictEqual(notice.key, "native.detectNoMatch");
                assert.strictEqual(fixture.state.get("mcu.preference.probeRsChip"), target.name);
                host._nativeSamplingService.listChips = async () => {
                    fixture.state.set(iocKey, path.join(fixture.temp, "another.ioc"));
                    return [target];
                };
                fixture.state.delete("mcu.preference.probeRsChip");
                fixture.settings.delete("probeRsChip");
                assert.strictEqual(await controller.detectChip(true), null);
                assert.strictEqual(
                    fixture.settings.has("probeRsChip"),
                    false,
                    "a newer project choice takes precedence"
                );
                fixture.state.set(iocKey, project);
                host._nativeSamplingService.listChips = async () => {
                    fixture.settings.set("probeRsChip", "manually-selected");
                    return [target];
                };
                assert.strictEqual(await controller.detectChip(true), null);
                assert.strictEqual(fixture.settings.get("probeRsChip"), "manually-selected");
                host._nativeSamplingService.listChips = listChips;

                fixture.state.delete(iocKey);
                assert.strictEqual(await controller.detectChip(true), null);
                assert.strictEqual(notice.key, "native.detectNoProject");
                fixture.state.set(iocKey, project);
                fs.writeFileSync(project, "Mcu.CPN=STM32H750VBT6\nMcu.CPN=STM32F407VGT6");
                assert.strictEqual(await controller.detectChip(true), null);
                assert.strictEqual(notice.key, "native.detectNoModel");
                fixture.settings.set("backend", "openocd");
                controller.status();
                assert.strictEqual(notice, undefined);
            }
        );
        await scenario("probe-rs workspace auto-detect discovers ARM ELF alongside CubeMX chip selection", async () => {
            const elfDir = path.join(fixture.temp, "build");
            fs.mkdirSync(elfDir, { recursive: true });
            const armElf = path.join(elfDir, "app.elf");
            fs.writeFileSync(armElf, buildElf32());
            const originalFindFiles = fixture.vscode.workspace.findFiles;
            fixture.vscode.workspace.findFiles = async () => [{ fsPath: armElf }];
            let bound = 0;
            host._elfView = { refreshBindings: async () => bound++ };
            fixture.settings.set("backend", "probe-rs");
            fixture.settings.set("probeRsChip", "STM32H750VB");
            fixture.state.delete(CACHE_KEYS.elfPath);
            fixture.state.delete(CACHE_KEYS.iocPath);
            try {
                // Chip already configured: background detectWorkspace still finds and binds ELF.
                assert.strictEqual(await controller.detectWorkspace(false), true);
                assert.strictEqual(fixture.state.get(CACHE_KEYS.elfPath), armElf.replace(/\\/g, "/"));
                assert.strictEqual(bound, 1);
                // Busy probe rejects forced detectWorkspace before modifying ELF.
                fixture.state.delete(CACHE_KEYS.elfPath);
                busy = true;
                await assert.rejects(controller.detectWorkspace(true), /busy/);
                assert.strictEqual(fixture.state.has(CACHE_KEYS.elfPath), false);
            } finally {
                busy = false;
                fixture.vscode.workspace.findFiles = originalFindFiles;
            }
        });
        await scenario(
            "backend picker folds probe-specific backends, supports inline toggle and search, and recommends connected hardware",
            async () => {
                const pickerFixture = createFixture();
                const clock = new FakeClock();
                let usbDevices = [];
                let nearDapSerial = [];
                let nearDapWifi = [];
                let nearDapProbes = 0;
                let usbScans = 0;
                let lang = "zh";
                let quickPickSteps = [];
                let nextChoice = null;
                let editable = true;
                pickerFixture.vscode.window = {
                    showQuickPick: async (options) => {
                        quickPickSteps.push(options);
                        return typeof nextChoice === "function" ? nextChoice(options) : null;
                    }
                };
                const pickerHost = {
                    _context: pickerFixture.context,
                    _probeCoordinator: { anyActive: () => !editable },
                    _assertConnectionEditable() {
                        if (!editable) throw new Error("busy");
                    },
                    _connectedProbes: {
                        inventory: () => ({
                            latest: { inventory: { available: true, devices: usbDevices } },
                            scan: async () => {
                                usbScans++;
                                return { inventory: { available: true, devices: usbDevices } };
                            }
                        })
                    },
                    _t: (key, params) => t(lang, key, params),
                    updateView: async () => {}
                };
                const registry = new BackendRegistry();
                registry.register(createOpenOcdBackend(pickerHost, { vscode: pickerFixture.vscode }));
                registry.register(createProbeRsBackend(pickerHost, { vscode: pickerFixture.vscode }));
                registry.register(
                    createXrDapBackend(pickerHost, {
                        vscode: pickerFixture.vscode,
                        isNativeAvailable: () => true
                    })
                );
                registry.register(
                    createNearDapBackend(pickerHost, {
                        vscode: pickerFixture.vscode,
                        clock,
                        isSerialAvailable: () => true,
                        discoverProbes: async () => {
                            nearDapProbes++;
                            return nearDapSerial;
                        },
                        discoverWifiProbes: async () => nearDapWifi
                    })
                );
                const router = new BackendRouter({
                    registry,
                    workspaceState: pickerFixture.context.workspaceState,
                    clock,
                    getConfig: () => pickerFixture.vscode.workspace.getConfiguration("emberprobe")
                });
                pickerHost._backendRegistry = registry;
                pickerHost._backendRouter = router;
                const pickerController = new SamplingConfiguration({
                    host: pickerHost,
                    vscode: pickerFixture.vscode,
                    clock
                });

                const pickAfterExpand = (targetId) => (opts) => {
                    const target = opts.find((o) => o.id === targetId);
                    if (target) return target;
                    return opts.find((o) => o.toggleProbeSpecific) || null;
                };

                try {
                    // 1. Default state folds Near-DAP / XR-DAP behind the probe-specific group entry; clicking expands and re-folds.
                    quickPickSteps = [];
                    let toggleCount = 0;
                    nextChoice = (opts) => {
                        if (toggleCount < 2) {
                            toggleCount++;
                            return opts.find((o) => o.toggleProbeSpecific);
                        }
                        return null;
                    };
                    assert.strictEqual(await pickerController.selectBackend(), null);
                    assert.strictEqual(quickPickSteps.length, 3);
                    assert.deepStrictEqual(
                        quickPickSteps[0].map(({ id, value, label, description, picked, toggleProbeSpecific }) => ({
                            id,
                            value,
                            label,
                            description,
                            picked,
                            toggleProbeSpecific
                        })),
                        [
                            {
                                id: "openocd",
                                value: "openocd",
                                label: "OpenOCD（推荐）",
                                description: undefined,
                                picked: true,
                                toggleProbeSpecific: undefined
                            },
                            {
                                id: "probe-rs",
                                value: "probe-rs",
                                label: "probe-rs",
                                description: undefined,
                                picked: false,
                                toggleProbeSpecific: undefined
                            },
                            {
                                id: "__toggleProbeSpecific__",
                                value: undefined,
                                label: "$(chevron-right) 特定调试器后端",
                                description: "Near-DAP / XR-DAP",
                                picked: undefined,
                                toggleProbeSpecific: true
                            }
                        ]
                    );
                    assert.deepStrictEqual(
                        quickPickSteps[1].map(({ id, value, label, description, picked }) => ({
                            id,
                            value,
                            label,
                            description,
                            picked
                        })),
                        [
                            {
                                id: "openocd",
                                value: "openocd",
                                label: "OpenOCD（推荐）",
                                description: undefined,
                                picked: true
                            },
                            {
                                id: "probe-rs",
                                value: "probe-rs",
                                label: "probe-rs",
                                description: undefined,
                                picked: false
                            },
                            {
                                id: "__toggleProbeSpecific__",
                                value: undefined,
                                label: "$(chevron-down) 特定调试器后端",
                                description: undefined,
                                picked: undefined
                            },
                            {
                                id: "near-dap",
                                value: "near-dap",
                                label: "$(blank) Near-DAP",
                                description: "仅支持特定调试器",
                                picked: false
                            },
                            {
                                id: "xrdap",
                                value: "openocd",
                                label: "$(blank) XR-DAP",
                                description: "仅支持特定调试器",
                                picked: false
                            }
                        ]
                    );
                    assert.strictEqual(
                        quickPickSteps[2].length,
                        3,
                        "clicking expanded header folds specific backends again"
                    );
                    assert.strictEqual(usbScans, 1);

                    // 2. XR-DAP connected -> folded summary highlights XR-DAP（推荐）, OpenOCD drops（推荐）, expanding and picking XR-DAP selects openocd.
                    pickerFixture.state.set(CACHE_KEYS.backend, "probe-rs");
                    usbDevices = [
                        { id: "usb:1", family: "cmsis-dap", vid: "1d50", pid: "6199", serial: "XRobot-XRDAP-01" }
                    ];
                    quickPickSteps = [];
                    nextChoice = pickAfterExpand("xrdap");
                    assert.strictEqual(await pickerController.selectBackend(), true);
                    assert.strictEqual(quickPickSteps[0].find((o) => o.id === "openocd").label, "OpenOCD");
                    assert.strictEqual(
                        quickPickSteps[0].find((o) => o.toggleProbeSpecific).description,
                        "XR-DAP（推荐） / Near-DAP"
                    );
                    const expandedXr = quickPickSteps[1].find((o) => o.id === "xrdap");
                    assert.strictEqual(expandedXr.label, "$(blank) XR-DAP（推荐）");
                    assert.strictEqual(expandedXr.description, "仅支持特定调试器");
                    assert.strictEqual(pickerFixture.state.get(CACHE_KEYS.backend), "openocd");

                    // With backend already openocd and XR-DAP connected, picked highlights XR-DAP rather than duplicating OpenOCD.
                    quickPickSteps = [];
                    nextChoice = (opts) =>
                        quickPickSteps.length === 1 ? opts.find((o) => o.toggleProbeSpecific) : null;
                    await pickerController.selectBackend();
                    assert.strictEqual(quickPickSteps[1].find((o) => o.id === "xrdap").picked, true);
                    assert.strictEqual(quickPickSteps[1].find((o) => o.id === "openocd").picked, false);

                    // 3. Near-DAP connected -> Near-DAP (Recommended) in English, OpenOCD drops Recommended.
                    usbDevices = [];
                    nearDapSerial = [{ port: "COM17", localMac: "E2BB006329A6" }];
                    lang = "en";
                    quickPickSteps = [];
                    nextChoice = pickAfterExpand("near-dap");
                    assert.strictEqual(await pickerController.selectBackend(), true);
                    assert.strictEqual(
                        quickPickSteps[0].find((o) => o.toggleProbeSpecific).label,
                        "$(chevron-right) Probe-specific backends"
                    );
                    assert.strictEqual(
                        quickPickSteps[0].find((o) => o.toggleProbeSpecific).description,
                        "Near-DAP (Recommended) / XR-DAP"
                    );
                    assert.strictEqual(
                        quickPickSteps[1].find((o) => o.id === "near-dap").label,
                        "$(blank) Near-DAP (Recommended)"
                    );
                    assert.strictEqual(
                        quickPickSteps[1].find((o) => o.id === "near-dap").description,
                        "Specific probes only"
                    );
                    assert.strictEqual(quickPickSteps[1].find((o) => o.id === "openocd").label, "OpenOCD");
                    assert.strictEqual(
                        quickPickSteps[1].find((o) => o.id === "xrdap").description,
                        "Specific probes only"
                    );
                    assert.strictEqual(quickPickSteps[1].find((o) => o.id === "probe-rs").description, undefined);
                    assert.equal(pickerFixture.settings.has("backend"), false);
                    assert.strictEqual(pickerFixture.state.get(CACHE_KEYS.backend), "near-dap");

                    // 4. Both XR-DAP and Near-DAP connected -> both marked Recommended inside folded group, OpenOCD unmarked.
                    lang = "zh";
                    usbDevices = [{ id: "usb:2", family: "cmsis-dap", name: "XR-DAP CMSIS-DAP", serial: "S-1" }];
                    quickPickSteps = [];
                    nextChoice = (opts) =>
                        quickPickSteps.length === 1 ? opts.find((o) => o.toggleProbeSpecific) : null;
                    await pickerController.selectBackend();
                    assert.strictEqual(
                        quickPickSteps[0].find((o) => o.toggleProbeSpecific).description,
                        "Near-DAP（推荐） / XR-DAP（推荐）"
                    );
                    assert.strictEqual(
                        quickPickSteps[1].find((o) => o.id === "near-dap").label,
                        "$(blank) Near-DAP（推荐）"
                    );
                    assert.strictEqual(
                        quickPickSteps[1].find((o) => o.id === "xrdap").label,
                        "$(blank) XR-DAP（推荐）"
                    );
                    assert.strictEqual(quickPickSteps[1].find((o) => o.id === "openocd").label, "OpenOCD");

                    // 5. Future probe-specific backend registered dynamically -> folded into the same group and marked（推荐）.
                    usbDevices = [];
                    nearDapSerial = [];
                    nearDapWifi = [];
                    await clock.advance(15000);
                    registry.register({
                        id: "future-dap",
                        displayName: "Future-DAP",
                        activationMode: "workspace-selected",
                        probeSpecific: true,
                        priority: 92,
                        transportKinds: ["usb"],
                        resolveCapabilities: () => ({}),
                        facets: {
                            discovery: {
                                detectConnectedHardware: async () => true
                            }
                        }
                    });
                    quickPickSteps = [];
                    nextChoice = (opts) =>
                        quickPickSteps.length === 1 ? opts.find((o) => o.toggleProbeSpecific) : null;
                    await pickerController.selectBackend();
                    assert.strictEqual(
                        quickPickSteps[0].find((o) => o.toggleProbeSpecific).description,
                        "Future-DAP（推荐） / Near-DAP / XR-DAP"
                    );
                    assert.strictEqual(
                        quickPickSteps[1].find((o) => o.id === "future-dap").label,
                        "$(blank) Future-DAP（推荐）"
                    );
                    assert.strictEqual(
                        quickPickSteps[1].find((o) => o.id === "future-dap").description,
                        "仅支持特定调试器"
                    );
                    assert.strictEqual(quickPickSteps[1].find((o) => o.id === "openocd").label, "OpenOCD");

                    // 6. Programmatic selectBackend(preferred) skips hardware probing and selects folded backends directly.
                    const probesBefore = nearDapProbes;
                    const scansBefore = usbScans;
                    assert.strictEqual(await pickerController.selectBackend("openocd"), true);
                    assert.strictEqual(pickerFixture.state.get(CACHE_KEYS.backend), "openocd");
                    assert.strictEqual(nearDapProbes, probesBefore);
                    assert.strictEqual(usbScans, scansBefore);

                    // 7. Programmatic selectBackend("xrdap") switches to its overlay target ("openocd").
                    pickerFixture.state.set(CACHE_KEYS.backend, "probe-rs");
                    assert.strictEqual(await pickerController.selectBackend("xrdap"), true);
                    assert.strictEqual(pickerFixture.state.get(CACHE_KEYS.backend), "openocd");

                    // 8. Works with only _backendRegistry (no _backendRouter) too.
                    pickerHost._backendRouter = null;
                    quickPickSteps = [];
                    nextChoice = (opts) =>
                        quickPickSteps.length === 1 ? opts.find((o) => o.toggleProbeSpecific) : null;
                    await pickerController.selectBackend();
                    assert.strictEqual(
                        quickPickSteps[1].find((o) => o.id === "future-dap").label,
                        "$(blank) Future-DAP（推荐）"
                    );

                    // 9. createQuickPick toggles in-place without closing, auto-expands on search, and disposes on pick.
                    pickerHost._backendRouter = router;
                    let createdQp = null;
                    pickerFixture.vscode.window.createQuickPick = () => {
                        let onAccept = null;
                        let onHide = null;
                        let onChangeValue = null;
                        createdQp = {
                            items: [],
                            activeItems: [],
                            selectedItems: [],
                            value: "",
                            placeholder: "",
                            matchOnDescription: false,
                            shown: 0,
                            hidden: 0,
                            disposed: 0,
                            onDidAccept: (fn) => (onAccept = fn),
                            onDidHide: (fn) => (onHide = fn),
                            onDidChangeValue: (fn) => (onChangeValue = fn),
                            show() {
                                this.shown++;
                            },
                            hide() {
                                this.hidden++;
                                onHide?.();
                            },
                            dispose() {
                                this.disposed++;
                            },
                            emitValue(v) {
                                this.value = v;
                                onChangeValue?.(v);
                            },
                            accept(item) {
                                this.selectedItems = item ? [item] : [];
                                this.activeItems = item ? [item] : [];
                                onAccept?.();
                            }
                        };
                        return createdQp;
                    };
                    const pickPromise = pickerController.selectBackend();
                    await new Promise((r) => setImmediate(r));
                    assert.ok(createdQp && createdQp.shown === 1);
                    assert.strictEqual(createdQp.items.length, 3, "starts folded in createQuickPick");
                    // Typing a folded backend name auto-expands, clearing folds back.
                    createdQp.emitValue("near");
                    assert.strictEqual(createdQp.items.length, 6, "typing folded backend name auto-expands");
                    createdQp.emitValue("");
                    assert.strictEqual(createdQp.items.length, 3, "clearing query collapses again");
                    // Accepting the toggle expands in place without hiding/disposing.
                    createdQp.accept(createdQp.items.find((o) => o.toggleProbeSpecific));
                    assert.strictEqual(createdQp.hidden, 0);
                    assert.strictEqual(createdQp.disposed, 0);
                    assert.strictEqual(createdQp.items.length, 6);
                    assert.strictEqual(createdQp.activeItems[0].id, "future-dap");
                    // Accepting Near-DAP commits the selection and disposes once.
                    createdQp.accept(createdQp.items.find((o) => o.id === "near-dap"));
                    assert.strictEqual(await pickPromise, true);
                    assert.equal(pickerFixture.settings.has("backend"), false);
                    assert.strictEqual(pickerFixture.state.get(CACHE_KEYS.backend), "near-dap");
                    assert.strictEqual(createdQp.disposed, 1);
                    delete pickerFixture.vscode.window.createQuickPick;
                } finally {
                    pickerFixture.dispose();
                }
            }
        );
    } finally {
        fixture.dispose();
    }
}
main()
    .then(() => console.log("Sampling configuration pickers passed"))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
