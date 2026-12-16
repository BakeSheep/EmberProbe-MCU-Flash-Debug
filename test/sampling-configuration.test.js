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
    const chips = [
        { name: "STM32C593RGT6", family: "STM32C593", core: "armv8m" },
        { name: "STM32F407VGTx", family: "STM32F4", core: "armv7em" }
    ];
    let busy = false;
    let changed = 0;
    let pick;
    fixture.vscode.window = { showQuickPick: (...args) => pick(...args) };
    const host = {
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
            assert.equal(fixture.settings.get("backend"), "probe-rs");
            assert.equal(changed, 1);
            pick = async () => undefined;
            assert.equal(await controller.selectBackend(), null);
            assert.equal(changed, 1);
            assert.equal(fixture.state.get(fixture.cacheKeys.mcuCore), "stm32f4x.cfg");
            assert.equal(fixture.state.get(fixture.cacheKeys.elfPath), fixture.elf);
        });
        await scenario("searchable chip choices keep the current chip first and save only its name", async () => {
            fixture.settings.set("probeRsChip", chips[1].name);
            pick = async (options, settings) => {
                assert.equal(settings.matchOnDescription, true);
                assert.equal(settings.matchOnDetail, true);
                assert.equal(options[0].label, chips[1].name);
                assert.equal(options[0].picked, true);
                return options.find((option) => option.label === chips[0].name);
            };
            assert.equal(await controller.selectChip(), true);
            assert.equal(fixture.settings.get("probeRsChip"), chips[0].name);
            assert.equal(fixture.settings.get("backend"), "probe-rs");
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
                assert.strictEqual(fixture.settings.get("probeRsChip"), target.name);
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
                assert.strictEqual(fixture.settings.get("probeRsChip"), target.name);
                host._nativeSamplingService.listChips = async () => {
                    fixture.state.set(iocKey, path.join(fixture.temp, "another.ioc"));
                    return [target];
                };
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
            "backend picker omits feature descriptions, includes XR-DAP, and dynamically recommends connected probe-specific backends",
            async () => {
                const pickerFixture = createFixture();
                const clock = new FakeClock();
                let usbDevices = [];
                let nearDapSerial = [];
                let nearDapWifi = [];
                let nearDapProbes = 0;
                let usbScans = 0;
                let lang = "zh";
                let quickPickOptions = [];
                let nextChoice = null;
                let editable = true;
                pickerFixture.vscode.window = {
                    showQuickPick: async (options) => {
                        quickPickOptions = options;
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

                try {
                    // 1. No probe-specific hardware connected -> OpenOCD（推荐）first, no descriptions on OpenOCD/probe-rs,
                    // Near-DAP and XR-DAP show "仅支持特定调试器".
                    nextChoice = () => null;
                    assert.strictEqual(await pickerController.selectBackend(), null);
                    assert.deepStrictEqual(
                        quickPickOptions.map(({ id, value, label, description, picked }) => ({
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
                                id: "near-dap",
                                value: "near-dap",
                                label: "Near-DAP",
                                description: "仅支持特定调试器",
                                picked: false
                            },
                            {
                                id: "xrdap",
                                value: "openocd",
                                label: "XR-DAP",
                                description: "仅支持特定调试器",
                                picked: false
                            },
                            {
                                id: "probe-rs",
                                value: "probe-rs",
                                label: "probe-rs",
                                description: undefined,
                                picked: false
                            }
                        ]
                    );
                    assert.strictEqual(usbScans, 1);

                    // 2. XR-DAP connected -> XR-DAP（推荐）moves to top, OpenOCD drops（推荐）, picking XR-DAP selects openocd.
                    pickerFixture.settings.set("backend", "probe-rs");
                    usbDevices = [
                        { id: "usb:1", family: "cmsis-dap", vid: "1d50", pid: "6199", serial: "XRobot-XRDAP-01" }
                    ];
                    nextChoice = (opts) => opts.find((o) => o.id === "xrdap");
                    assert.strictEqual(await pickerController.selectBackend(), true);
                    assert.strictEqual(quickPickOptions[0].id, "xrdap");
                    assert.strictEqual(quickPickOptions[0].label, "XR-DAP（推荐）");
                    assert.strictEqual(quickPickOptions[0].description, "仅支持特定调试器");
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "openocd").label, "OpenOCD");
                    assert.strictEqual(pickerFixture.settings.get("backend"), "openocd");

                    // With backend already openocd and XR-DAP connected, picked highlights XR-DAP rather than duplicating OpenOCD.
                    nextChoice = () => null;
                    await pickerController.selectBackend();
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "xrdap").picked, true);
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "openocd").picked, false);

                    // 3. Near-DAP connected -> Near-DAP（推荐）, OpenOCD drops（推荐）, English labels render cleanly too.
                    usbDevices = [];
                    nearDapSerial = [{ port: "COM17", localMac: "E2BB006329A6" }];
                    lang = "en";
                    nextChoice = (opts) => opts.find((o) => o.id === "near-dap");
                    assert.strictEqual(await pickerController.selectBackend(), true);
                    assert.strictEqual(quickPickOptions[0].id, "near-dap");
                    assert.strictEqual(quickPickOptions[0].label, "Near-DAP (Recommended)");
                    assert.strictEqual(quickPickOptions[0].description, "Specific probes only");
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "openocd").label, "OpenOCD");
                    assert.strictEqual(
                        quickPickOptions.find((o) => o.id === "xrdap").description,
                        "Specific probes only"
                    );
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "probe-rs").description, undefined);
                    assert.strictEqual(pickerFixture.settings.get("backend"), "near-dap");

                    // 4. Both XR-DAP and Near-DAP connected -> both marked Recommended, OpenOCD unmarked.
                    lang = "zh";
                    usbDevices = [{ id: "usb:2", family: "cmsis-dap", name: "XR-DAP CMSIS-DAP", serial: "S-1" }];
                    nextChoice = () => null;
                    await pickerController.selectBackend();
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "near-dap").label, "Near-DAP（推荐）");
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "xrdap").label, "XR-DAP（推荐）");
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "openocd").label, "OpenOCD");

                    // 5. Future probe-specific backend registered dynamically -> inherits "仅支持特定调试器" and gets（推荐）.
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
                    nextChoice = () => null;
                    await pickerController.selectBackend();
                    assert.strictEqual(quickPickOptions[0].id, "future-dap");
                    assert.strictEqual(quickPickOptions[0].label, "Future-DAP（推荐）");
                    assert.strictEqual(quickPickOptions[0].description, "仅支持特定调试器");
                    assert.strictEqual(quickPickOptions.find((o) => o.id === "openocd").label, "OpenOCD");

                    // 6. Programmatic selectBackend(preferred) skips hardware probing.
                    const probesBefore = nearDapProbes;
                    const scansBefore = usbScans;
                    assert.strictEqual(await pickerController.selectBackend("openocd"), true);
                    assert.strictEqual(pickerFixture.settings.get("backend"), "openocd");
                    assert.strictEqual(nearDapProbes, probesBefore);
                    assert.strictEqual(usbScans, scansBefore);

                    // 7. Programmatic selectBackend("xrdap") switches to its overlay target ("openocd").
                    pickerFixture.settings.set("backend", "probe-rs");
                    assert.strictEqual(await pickerController.selectBackend("xrdap"), true);
                    assert.strictEqual(pickerFixture.settings.get("backend"), "openocd");

                    // 8. Works with only _backendRegistry (no _backendRouter) too.
                    pickerHost._backendRouter = null;
                    nextChoice = () => null;
                    await pickerController.selectBackend();
                    assert.strictEqual(quickPickOptions[0].id, "future-dap");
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
