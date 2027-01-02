"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const { buildElf32 } = require("./helpers/elf-fixture");
const { loadModule } = require("./helpers/load-module");
const { createFixture, withService } = require("./helpers/service-fixture");
const { scenario } = require("./helpers/scenario");
const { prepareProbeConnection } = require("../src/hardware/probePreflight");
const flashCommon = require("../src/hardware/flashCommon");
const { checkOpenOcdVersion, parseOpenOcdVersion } = flashCommon;

function simulatedOpenOcd(executable) {
    const launch = { executable };
    const capture = {};
    const common = loadModule("src/hardware/flashCommon.js", {
        "./openocdLaunch": {
            ...require("../src/hardware/openocdLaunch"),
            resolveExecutablePath: (value) => value,
            resolveOpenOcdLaunch: () => launch
        },
        "./probePreflight": {
            prepareProbeConnection: async (options, dependencies) => {
                capture.options = options;
                const prepared = await prepareProbeConnection(options, {
                    ...dependencies,
                    resolveLaunch: () => launch,
                    checkCapability: async () => ({ adapterFamily: "cmsis-dap" })
                });
                return capture.profile ? { ...prepared, profile: capture.profile } : prepared;
            }
        },
        child_process: {
            spawn: (binary, args) => {
                assert.strictEqual(binary, executable);
                assert.deepStrictEqual(args, ["--version"]);
                const child = new EventEmitter();
                child.stdout = new PassThrough();
                child.stderr = new PassThrough();
                child.kill = () => {};
                process.nextTick(() => {
                    child.stdout.write("Open On-Chip Debugger 0.12.0\n");
                    child.emit("close", 0);
                });
                return child;
            }
        }
    });
    return { common, capture };
}

(async () => {
    await scenario("Preserve the configured probe, explicit overrides and TCP profile evidence", async () => {
        const fixture = createFixture();
        const workspace = fs.realpathSync(fixture.temp);
        try {
            const elf = path.join(workspace, "app.elf");
            fs.writeFileSync(elf, buildElf32());
            const config = {
                elf: "app.elf",
                debugger: "cmsis-dap.cfg",
                mcu: "geehy/apm32f4x.cfg",
                resolvedOpenOcdPath: path.join(workspace, "resolved-openocd"),
                probeSerial: "",
                selectedProbe: {
                    version: 3,
                    probe: "cmsis-dap.cfg",
                    probeSerial: "probe-A",
                    family: "cmsis-dap",
                    deviceId: "probe-A",
                    source: "user"
                }
            };
            const devices = ["probe-A", "probe-B"].map((serial) => ({ family: "cmsis-dap", serial, id: serial }));
            const inventory = { available: true, devices, notes: [] };
            const deps = {
                call: async (root, method) => {
                    assert.strictEqual(root, workspace);
                    if (method === "config.get") return config;
                    assert.strictEqual(method, "probe.list");
                    return inventory;
                }
            };
            const { common, capture } = simulatedOpenOcd(config.resolvedOpenOcdPath);
            const selected = await common.preflight({ workspace }, deps);
            assert.strictEqual(selected.ready, true);
            assert.strictEqual(path.normalize(selected.elf), path.normalize(elf));
            assert.match(selected.elfSha256, /^[0-9a-f]{64}$/);
            assert.strictEqual(selected.probeSerial, "probe-A");
            assert.strictEqual(common.probeSerialOverride(selected), undefined);
            inventory.devices = [devices[1]];
            const missing = await common.preflight({ workspace }, deps);
            assert.strictEqual(missing.ready, false);
            assert.ok(missing.diagnostics.some(({ error }) => error.code === "PROBE_SELECTED_NOT_FOUND"));
            config.cmsisDapQuirk = "enable";
            capture.profile = { family: "cmsis-dap", kind: "tcp", backend: "tcp" };
            const explicit = await common.preflight({ workspace, "probe-serial": "probe-B" }, deps);
            assert.strictEqual(explicit.ready, true);
            assert.strictEqual(common.probeSerialOverride(explicit), "probe-B");
            assert.strictEqual(explicit.backendKind, "tcp");
            assert.strictEqual(capture.options.cmsisDapQuirk, "enable");
        } finally {
            fixture.dispose();
        }
    });

    await scenario("Keep the Bridge failure when preflight cannot finish", async () => {
        await withService(async (fixture) => {
            const result = await require("../src/hardware/flashCommon").preflight(
                { workspace: fixture.temp, elf: "missing.elf", target: "stm32f4x.cfg", probe: "stlink.cfg" },
                {
                    call: async () => {
                        throw Object.assign(new Error("Bridge unavailable"), { code: "BRIDGE_UNAVAILABLE" });
                    }
                }
            );
            assert.strictEqual(result.ready, false);
            assert.strictEqual(result.diagnostics[0].error.code, "BRIDGE_UNAVAILABLE");
        });
    });

    await scenario("Use the selected MCU and USB probe for MCP native Flash preflight", async () => {
        await withService(async (fixture) => {
            fs.writeFileSync(fixture.elf, buildElf32());
            const nativeConfig = {
                backend: "probe-rs",
                probeRsChip: "STM32H750VB",
                debugger: "cmsis-dap.cfg",
                transport: "swd",
                openocdPath: "missing-openocd",
                adapterSpeedKhz: 4000,
                selectedProbe: { source: "user", probe: "cmsis-dap.cfg", family: "cmsis-dap", probeSerial: "ABC" }
            };
            const options = { workspace: fixture.temp, elf: fixture.elf };
            const nativePreflight = (overrides = {}) =>
                flashCommon.preflight(options, {
                    call: async (_workspace, method) => {
                        assert.equal(method, "config.get", "Native preflight must avoid OpenOCD and probe detection");
                        return { ...nativeConfig, ...overrides };
                    }
                });
            const nativePlan = await nativePreflight();
            assert.equal(nativePlan.ready, true);
            assert.equal(flashCommon.safeFlashPlan(nativePlan), true);
            const nativeRequest = flashCommon.flashRequest(nativePlan);
            assert.equal(nativeRequest.backend, "probe-rs");
            assert.equal(nativeRequest.openocd, undefined);
            assert.equal(nativeRequest.target, "STM32H750VB");
            assert.equal(nativeRequest.probeSerial, "ABC");
            assert.equal(nativeRequest.adapterSpeedKhz, 4000);
            const customScriptStlink = await nativePreflight({
                debugger: "board/custom_board.cfg",
                adapterSpeedKhz: 0,
                selectedProbe: { source: "user", probe: "board/custom_board.cfg", family: "stlink", probeSerial: "ST1" }
            });
            assert.equal(customScriptStlink.ready, true);
            assert.equal(customScriptStlink.adapterSpeedKhz, 8000);
            const unsupported = await nativePreflight({
                probeRsChip: "STM32C593RGT6",
                flashUnavailable: { code: "BACKEND_UNSUPPORTED", message: "Flash unavailable" }
            });
            assert.equal(unsupported.ready, false);
            assert.equal(unsupported.diagnostics[0].error.code, "BACKEND_UNSUPPORTED");
        });
    });

    await scenario(
        "Delegate preflight to Bridge flash.plan when supported, and fail closed offline for non-OpenOCD backends",
        async () => {
            await withService(async (fixture) => {
                fs.writeFileSync(fixture.elf, buildElf32());
                const called = [];
                const bridgedPlan = {
                    workspace: fs.realpathSync(fixture.temp),
                    backend: "near-dap",
                    bridged: true,
                    backendKind: "tcp",
                    target: "stm32f4x.cfg",
                    probe: "cmsis-dap-tcp.cfg",
                    openocd: "/bin/openocd",
                    transport: "swd",
                    probeSerial: "",
                    adapterSpeedKhz: 0,
                    elf: fixture.elf,
                    elfSha256: "a".repeat(64),
                    ready: true,
                    notes: [],
                    diagnostics: []
                };
                const delegated = await flashCommon.preflight(
                    { workspace: fixture.temp, elf: fixture.elf, "adapter-speed-khz": 4000 },
                    {
                        call: async (_workspace, method, params) => {
                            called.push({ method, params });
                            if (method === "config.get") {
                                assert.strictEqual(params?.resolveOpenOcd, undefined);
                                return { backend: "near-dap", supportsFlashPlan: true };
                            }
                            assert.strictEqual(method, "flash.plan");
                            assert.strictEqual(params.adapterSpeedKhz, 4000);
                            return bridgedPlan;
                        }
                    }
                );
                assert.deepStrictEqual(delegated, bridgedPlan);
                assert.deepStrictEqual(
                    called.map((c) => c.method),
                    ["config.get", "flash.plan"]
                );
                assert.strictEqual(flashCommon.safeFlashPlan(bridgedPlan), true);
                assert.strictEqual(
                    flashCommon.safeFlashPlan({
                        backend: "openocd",
                        openocd: "",
                        target: "../escape.cfg",
                        probe: "cmsis-dap.cfg"
                    }),
                    false
                );
                assert.strictEqual(
                    flashCommon.safeFlashPlan({
                        backend: "custom-flash",
                        usesOpenOcdScripts: false,
                        target: "STM32G474RE",
                        probe: "custom-link"
                    }),
                    true
                );
                assert.strictEqual(
                    flashCommon.safeFlashPlan({
                        backend: "custom-flash",
                        usesOpenOcdScripts: false,
                        target: "bad;rm -rf"
                    }),
                    false
                );

                // Without Bridge flash.plan, non-OpenOCD / hidden-debugger backends must fail closed instead of probing USB OpenOCD.
                const failClosed = await flashCommon.preflight(
                    { workspace: fixture.temp, elf: fixture.elf },
                    {
                        call: async (_workspace, method) => {
                            assert.strictEqual(method, "config.get");
                            return {
                                backend: "near-dap",
                                backendStatus: {
                                    backend: "near-dap",
                                    usesOpenOcdEnvironment: true,
                                    hideDebuggerRow: true
                                }
                            };
                        }
                    }
                );
                assert.strictEqual(failClosed.ready, false);
                assert.strictEqual(failClosed.backend, "near-dap");
                assert.strictEqual(failClosed.diagnostics[0].error.code, "BACKEND_UNSUPPORTED");
            });
        }
    );

    assert.strictEqual(parseOpenOcdVersion("Open On-Chip Debugger 0.11.0-rc2"), "0.11.0-rc2");
    assert.strictEqual(checkOpenOcdVersion("0.11.0").compatible, false);
    assert.strictEqual(checkOpenOcdVersion("0.12.0-7").compatible, true);
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
