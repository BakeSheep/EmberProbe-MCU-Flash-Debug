"use strict";

const assert = require("assert");
const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const { scenario } = require("./helpers/scenario");
const { writeLoadableElf } = require("./helpers/stldr-fixture");
const {
    buildInternalSectorGuard,
    buildDeploymentOpenOcdCommands,
    detectRamOrWorkAreaIssue
} = require("../src/deployment/openocdScript");
const { diagnoseOpenOcdFailure } = require("../src/hardware/openocdDiagnostics");
const { buildOpenOcdProgramCommands } = require("../src/hardware/openocdFlashExec");
const { prepareOpenOcdDeploymentIdentity } = require("../src/backends/openocd/deployment");
const { prepareProbeRsDeploymentIdentity } = require("../src/backends/probeRs/deployment");
const { checkStldr } = require("../src/backends/openocd/loaderCapability");
const { FlashService } = require("../src/services/flashService");
const { NativeFlashService } = require("../src/services/nativeFlashService");
const { probeDefaultOpenOcd } = require("../src/openocdChecker");
const { platformKey } = require("../src/openocdInstaller");
const { createExtensionContext } = require("../clion/host/vscode-shim");

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, "..");

async function runLiveOpenOcdGuard(executable, mockFlashListTcl, mockFlashInfoTcl, internalRanges, protectedBoot) {
    const guardCmd = buildInternalSectorGuard(internalRanges, protectedBoot);
    const preamble = [
        "noinit",
        'proc target {sub} { if {$sub eq "current"} { return "mock.cpu" } }',
        "proc flash {sub args} { " +
            `if {$sub eq "list"} { return ${mockFlashListTcl} }; ` +
            'if {$sub eq "probe"} { return "" }; ' +
            `if {$sub eq "info"} { echo ${mockFlashInfoTcl}; return "" } }`
    ];
    try {
        const { stdout, stderr } = await execFileAsync(
            executable,
            [...preamble, guardCmd, "shutdown"].flatMap((c) => ["-c", c]),
            { timeout: 8000, maxBuffer: 256 * 1024, encoding: "utf8", windowsHide: true, shell: false }
        );
        return { ok: true, output: stdout + "\n" + stderr };
    } catch (error) {
        return { ok: false, output: String(error.stdout || "") + "\n" + String(error.stderr || "") };
    }
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-dep-exec-"));
    try {
        scenario("buildDeploymentOpenOcdCommands generates internal, external, hybrid, and UID-bound sequences", () => {
            const cmds = buildDeploymentOpenOcdCommands(
                {
                    internalElf: "/tmp/boot.elf",
                    internalRanges: [[0x08000000, 0x08004000]],
                    protectedBoot: null,
                    external: {
                        loaderFile: "/tmp/qspi.stldr",
                        info: { base: 0x90000000, size: 0x01000000 },
                        eraseRuns: [{ firstSector: 0, lastSector: 2 }],
                        slices: [{ file: "/tmp/s0.bin", bankOffset: 0, start: 0x90000000, end: 0x90000004, size: 4 }]
                    }
                },
                "stm32h7x.cfg",
                { expectedUid: "33002d000851393238343036" }
            );
            assert.ok(cmds.includes("flash bank ep.external stldr 0 0 1 1 [target current]"));
            assert.ok(cmds.some((c) => c.startsWith("stldr set_loader ep.external ")));
            assert.ok(cmds.includes("init"));
            const body = cmds.at(-1);
            assert.ok(body.includes("33002D000851393238343036"), "UID comparison must normalize to uppercase");
            assert.ok(body.includes("dict exists $_ep_target_id uid"));
            assert.ok(body.includes("flash write_image erase"));
            assert.ok(body.indexOf("test_image") < body.indexOf("flash write_image erase"));
            assert.ok(body.indexOf("0x90000000 bin") < body.indexOf("flash write_image erase"));
            assert.ok(body.indexOf("flash probe ep.external") < body.indexOf("flash write_image erase"));
            assert.ok(body.includes("flash erase_sector ep.external 0 2"));
            assert.ok(body.includes("flash write_bank ep.external"));
            assert.ok(body.includes("flash verify_bank ep.external"));
            assert.ok(body.includes("EP_DEPLOYMENT_OK"));
            assert.ok(body.includes("EP_FLASH_STAGE=reset_run"));

            const routed = buildOpenOcdProgramCommands(
                "",
                "stm32h7x.cfg",
                {
                    deploymentStaged: {
                        internalElf: "/tmp/boot.elf",
                        internalRanges: [[0x08000000, 0x08004000]],
                        protectedBoot: null,
                        external: null
                    }
                },
                {}
            );
            assert.ok(routed.at(-1).includes("EP_DEPLOYMENT_OK"));

            const ramCmds = buildOpenOcdProgramCommands(
                "/tmp/ram.elf",
                "stm32f4x.cfg",
                { ramIssue: { kind: "workAreaOverlap", allRam: true } },
                {}
            );
            assert.ok(ramCmds.some((c) => c.includes("program")));
        });

        scenario("RAM/work-area overlap detector and OpenOCD diagnostics (Issue #57 & Bootloader guard)", () => {
            assert.deepStrictEqual(detectRamOrWorkAreaIssue([[0x20000000, 0x20008000]], "stm32h7x.cfg"), {
                kind: "workAreaOverlap",
                allRam: true
            });
            assert.deepStrictEqual(detectRamOrWorkAreaIssue([[0x24000000, 0x24010000]], "stm32h7x.cfg"), {
                kind: "ramOnly",
                allRam: true
            });
            assert.strictEqual(detectRamOrWorkAreaIssue([[0x08000000, 0x08020000]], "stm32h7x.cfg"), null);

            const imageDiag = diagnoseOpenOcdFailure(["EP_IMAGE_LAYOUT_ERROR Incomplete image layout"]);
            assert.strictEqual(imageDiag.code, "DEPLOYMENT_IMAGE_LAYOUT");
            const guardDiag = diagnoseOpenOcdFailure([
                "EP_BOOTLOADER_GUARD_ERROR Sector stm32f4x.flash #3 (0x0800C000-0x0800FFFF) overlaps protected bootloader 0x08000000-0x0800FFFF"
            ]);
            assert.strictEqual(guardDiag.code, "DEPLOYMENT_BOOTLOADER_PROTECTED");

            const geoDiag = diagnoseOpenOcdFailure(["Error: External Flash bank geometry mismatch"]);
            assert.strictEqual(geoDiag.code, "EXTERNAL_FLASH_GEOMETRY_MISMATCH");

            const uidDiag = diagnoseOpenOcdFailure(["Error: Target chip UID does not match trusted loader binding"]);
            assert.strictEqual(uidDiag.code, "TARGET_UID_MISMATCH");

            const verifyDiag = diagnoseOpenOcdFailure(["Error: verification failed"], {
                ramIssue: { kind: "workAreaOverlap", allRam: true }
            });
            assert.strictEqual(verifyDiag.code, "FLASH_VERIFY_FAILED");
            assert.ok(verifyDiag.suggestedActions.some((s) => s.includes("RAM 直载调试")));
            assert.ok(verifyDiag.suggestedActions.some((s) => s.includes("暂停")));
        });

        await scenario(
            "Generic OpenOCD & probe-rs deployment identity work for arbitrary targets and auto-bind single USB probe",
            async () => {
                const ocdId = await prepareOpenOcdDeploymentIdentity(
                    {
                        _probeConnectionService: {
                            getConfig: () => ({
                                mcu: "target/stm32g4x.cfg",
                                debugger: "interface/stlink.cfg",
                                transport: "swd"
                            }),
                            getSuccessfulConnection: () => null
                        },
                        _connectedProbes: {
                            scan: async () => ({
                                devices: [{ id: "dev-1", family: "stlink", serial: "002A001B", selectable: true }]
                            })
                        }
                    },
                    { profile: { target: "" } }
                );
                assert.strictEqual(ocdId.script, "target/stm32g4x.cfg");
                assert.strictEqual(ocdId.probeSerial, "002A001B");

                const prsId = prepareProbeRsDeploymentIdentity(
                    {
                        snapshot: () => ({ probeRsChip: "STM32G474RETx", probeRsTargetDescription: "" }),
                        requireSelectedProbe: () => ({ probeSerial: "PRS12345", deviceId: "d1" })
                    },
                    { profile: { mode: "internal" }, loader: null }
                );
                assert.strictEqual(prsId.target, "STM32G474RETx");
                assert.strictEqual(prsId.probeSerial, "PRS12345");

                assert.throws(
                    () =>
                        prepareProbeRsDeploymentIdentity(
                            { snapshot: () => ({}), requireSelectedProbe: () => ({}) },
                            { profile: { mode: "external" }, loader: { file: "a.stldr" } }
                        ),
                    (err) => err.i18nKey === "deployment.externalBackend"
                );
            }
        );

        await scenario(
            "FlashService handles external-only OpenOCD deployment and NativeFlashService validates expectedImageBytes",
            async () => {
                let capturedOptions = null;
                const flashService = new FlashService(
                    {
                        runOpenOcd: async (_vscode, opts) => {
                            capturedOptions = opts;
                            return { code: 0 };
                        }
                    },
                    null
                );
                let recorded = null;
                await flashService.download(
                    {},
                    {
                        backend: "openocd",
                        executable: "openocd",
                        probe: "stlink.cfg",
                        target: "stm32h7x.cfg",
                        probeSerial: "ABC123",
                        deployment: {
                            identity: { probe: "stlink.cfg", probeSerial: "ABC123", script: "stm32h7x.cfg" },
                            displayName: "QSPI App",
                            expectedUid: "33002d000851393238343036",
                            plan: {
                                digest: "a".repeat(64),
                                symbols: { path: "/ws/app.elf", sha256: "b".repeat(64) }
                            },
                            assertCurrent() {},
                            stage: async (dir) => {
                                const slice = path.join(dir, "s0.bin");
                                fs.writeFileSync(slice, Buffer.from([1, 2, 3, 4]));
                                return {
                                    internalElf: null,
                                    internalRanges: [],
                                    protectedBoot: null,
                                    external: {
                                        loaderFile: path.join(dir, "qspi.stldr"),
                                        info: { base: 0x90000000, size: 0x1000000 },
                                        eraseRuns: [{ firstSector: 0, lastSector: 0 }],
                                        slices: [{ file: slice, bankOffset: 0, bytes: 4 }]
                                    }
                                };
                            }
                        },
                        onDownloaded: (entry) => {
                            recorded = entry;
                        }
                    },
                    () => {}
                );
                assert.strictEqual(capturedOptions.elf, "");
                assert.strictEqual(capturedOptions.expectedUid, "33002d000851393238343036");
                assert.ok(capturedOptions.deploymentStaged.external);
                assert.strictEqual(recorded.sha256, "b".repeat(64));

                for (const mismatch of [
                    { probeSerial: "BBBB" },
                    { probeSerial: "" },
                    { adapterSerial: "BBBB" },
                    { adapterSerial: "" },
                    { deviceId: "other" },
                    { target: "stm32f4x.cfg" },
                    { transport: "jtag" },
                    { selectionIdentity: { serial: "BBBB" } }
                ]) {
                    const identity = {
                        probe: "stlink.cfg",
                        probeSerial: "AAAA",
                        script: "stm32h7x.cfg",
                        transport: "swd",
                        deviceId: "dev1"
                    };
                    capturedOptions = null;
                    await assert.rejects(
                        flashService.download(
                            {},
                            {
                                probe: identity.probe,
                                target: identity.script,
                                deployment: { identity, stage: () => ({}) },
                                prepare: async () => ({
                                    probeSerial: "AAAA",
                                    deviceId: "dev1",
                                    transport: "swd",
                                    ...mismatch
                                })
                            },
                            () => {}
                        ),
                        { i18nKey: "deployment.changed" }
                    );
                    assert.strictEqual(capturedOptions, null);
                }

                // NativeFlashService rejects plan.imageBytes !== expectedImageBytes.
                const elfFile = path.join(tmp, "native.elf");
                writeLoadableElf(elfFile, [{ address: 0x08010000, data: Buffer.from([1, 2, 3, 4]) }]);
                const nativeSvc = new NativeFlashService({
                    getConfig: () => ({ backend: "probe-rs", probeRsChip: "STM32F407VGTx", transport: "swd" }),
                    prepareConnection: async () => ({
                        chip: "STM32F407VGTx",
                        probe: "stlink",
                        probeSerial: "SER1",
                        transport: "swd",
                        adapterSpeedKhz: 4000,
                        nativeExecutable: "/fake/probe-rs",
                        executableSha256: "a".repeat(64),
                        selectionIdentity: { vendorId: 0x0483, productId: 0x3748, serial: "SER1" },
                        assertCurrent() {}
                    }),
                    createProcess: () => ({
                        start: async () => ({
                            chip: "STM32F407VGTx",
                            algorithm: "stm32f4xx_1024",
                            algorithmSha256: "c".repeat(64),
                            imageBytes: 999
                        }),
                        stop: async () => true
                    })
                });
                await assert.rejects(
                    () =>
                        nativeSvc.withPlan(
                            { cwd: tmp, elf: elfFile, elfSha256: "d".repeat(64), expectedImageBytes: 4 },
                            async () => {}
                        ),
                    { code: "PROBE_RS_PROTOCOL_ERROR" }
                );
            }
        );

        // Live bundled OpenOCD JimTcl execution verification (when platform archive exists).
        const plat = platformKey();
        const archive = plat ? path.join(REPO_ROOT, "resources", `openocd-${plat}.tar.gz`) : "";
        if (plat && fs.existsSync(archive)) {
            await scenario(
                "Live bundled OpenOCD verifies stldr capability and runtime internal sector guard",
                async () => {
                    const ctx = createExtensionContext({
                        extensionPath: REPO_ROOT,
                        storageDir: path.join(tmp, "ocd-ws"),
                        globalStorageDir: path.join(tmp, "ocd-global")
                    });
                    const probed = await probeDefaultOpenOcd("openocd", ctx);
                    assert.strictEqual(probed.found, true, `Bundled OpenOCD should extract: ${probed.error || ""}`);

                    const fakeVscode = {
                        workspace: {
                            isTrusted: true,
                            getConfiguration: () => ({
                                get: (_k, d) => d,
                                inspect: () => ({ globalValue: undefined })
                            })
                        }
                    };
                    assert.strictEqual(await checkStldr(fakeVscode, ctx, undefined, probed.path), true);

                    // Use the real ELF/BIN parser on a dummy adapter. No real flash command may run.
                    const internalElf = path.join(tmp, "app [test] $.elf");
                    const file = path.join(tmp, "external.bin");
                    writeLoadableElf(internalElf, [
                        { address: 0x08000000, data: Buffer.alloc(32) },
                        { address: 0x08000040, data: Buffer.alloc(12) }
                    ]);
                    fs.writeFileSync(file, Buffer.alloc(4));
                    const runLayout = async (ranges, setup = "") => {
                        const command = buildDeploymentOpenOcdCommands(
                            {
                                internalElf,
                                internalRanges: ranges,
                                external: {
                                    loaderFile: "mock.stldr",
                                    info: { base: 0x90000000, size: 65536 },
                                    eraseRuns: [{ firstSector: 0, lastSector: 0 }],
                                    slices: [{ file, bankOffset: 4, start: 0x90000004, end: 0x90000008, size: 4 }]
                                }
                            },
                            ""
                        ).at(-1);
                        const init =
                            "noinit; adapter driver dummy; tcl_port disabled; gdb_port disabled; telnet_port disabled; jtag newtap virtual cpu -irlen 4; target create virtual.cpu testee -chain-position virtual.cpu; init";
                        const stub = `proc reset {args} {}; proc poll {args} {}; proc target {args} {return cpu}; proc verify_image {args} {};
                        proc flash {op args} {switch $op {
                            list {return {{name bank driver mock base 0x08000000 size 0x10000 target cpu} {name ep.external driver stldr base 0x90000000 size 65536 target cpu}}}
                            probe - info - verify_bank {return}
                            default {echo EP_TEST_WRITE}
                        }}`;
                        const args = [init, stub + setup, command].flatMap((c) => ["-c", c]);
                        try {
                            const result = await execFileAsync(probed.path, args, { encoding: "utf8", timeout: 10000 });
                            return result.stdout + result.stderr;
                        } catch (error) {
                            return String(error.stdout) + error.stderr;
                        }
                    };
                    const layout = [
                        [0x08000000, 0x08000020],
                        [0x08000040, 0x0800004c]
                    ];
                    const ok = await runLayout(layout);
                    assert.match(ok, /EP_TEST_WRITE/);
                    assert.match(ok, /EP_DEPLOYMENT_OK/);
                    const blocked = async (ranges, setup = "") => {
                        const output = await runLayout(ranges, setup);
                        assert.match(output, /EP_IMAGE_LAYOUT_ERROR/);
                        assert.doesNotMatch(output, /EP_TEST_WRITE|EP_DEPLOYMENT_OK/);
                    };
                    await blocked(layout.slice(0, 1));
                    await blocked([...layout, [0x08000080, 0x08000090]]);
                    await blocked([[0x08000004, 0x08000024], layout[1]]);
                    await blocked(layout, "; proc test_image {args} {echo unexpected}");
                    await blocked(layout, "; proc test_image {args} {error invalid}");
                    fs.writeFileSync(file, Buffer.alloc(3));
                    await blocked(layout);

                    // Mock STM32F4 non-uniform sectors: #0..#3 16KB (0x08000000..0x0800FFFF), #4 64KB (0x08010000..0x0801FFFF), #5 128KB
                    const f4Banks =
                        "{{name stm32f4x.flash driver stm32f2x base 0x08000000 size 0x00100000 target mock.cpu}}";
                    const f4Info =
                        "{\t#  0: 0x00000000 (0x4000 16kB) not protected\n" +
                        "\t#  1: 0x00004000 (0x4000 16kB) not protected\n" +
                        "\t#  2: 0x00008000 (0x4000 16kB) not protected\n" +
                        "\t#  3: 0x0000c000 (0x4000 16kB) not protected\n" +
                        "\t#  4: 0x00010000 (0x10000 64kB) not protected\n" +
                        Array.from(
                            { length: 7 },
                            (_, i) =>
                                "\t#  " +
                                (i + 5) +
                                ": 0x" +
                                ((i + 1) * 0x20000).toString(16) +
                                " (0x20000 128kB) not protected"
                        ).join("\n") +
                        "}";

                    // Aligned App at 0x08010000 with Bootloader protected at 0x08000000..0x08010000 -> PASS!
                    const okRes = await runLiveOpenOcdGuard(
                        probed.path,
                        f4Banks,
                        f4Info,
                        [[0x08010000, 0x08024000]],
                        [0x08000000, 0x08010000]
                    );
                    assert.strictEqual(okRes.ok, true, `Aligned F4 app should pass guard:\n${okRes.output}`);
                    assert.ok(okRes.output.includes("EP_INTERNAL_GUARD_OK"));

                    // Misaligned App at 0x08018000 when Bootloader protection ends mid-sector #4 (0x08014000) -> FAIL!
                    const overlapRes = await runLiveOpenOcdGuard(
                        probed.path,
                        f4Banks,
                        f4Info,
                        [[0x08018000, 0x0801c000]],
                        [0x08000000, 0x08014000]
                    );
                    assert.strictEqual(overlapRes.ok, false, "Misaligned sector overlapping bootloader must fail");
                    assert.ok(overlapRes.output.includes("EP_BOOTLOADER_GUARD_ERROR"), overlapRes.output);

                    // Out-of-bounds image beyond 1 MiB Flash -> FAIL with EP_FLASH_BOUNDS_ERROR!
                    const oobRes = await runLiveOpenOcdGuard(
                        probed.path,
                        f4Banks,
                        f4Info,
                        [[0x08100000, 0x08101000]],
                        null
                    );
                    assert.strictEqual(oobRes.ok, false);
                    assert.ok(oobRes.output.includes("EP_FLASH_BOUNDS_ERROR"), oobRes.output);

                    for (const partial of [
                        f4Info.replace(/.*#  4:.*\n/, ""),
                        f4Info.replace(/.*#  11:.*}/, "}"),
                        f4Info.replace("0x00010000", "0x0000f000")
                    ]) {
                        const result = await runLiveOpenOcdGuard(
                            probed.path,
                            f4Banks,
                            partial,
                            [[0x08018000, 0x0801c000]],
                            [0x08000000, 0x08014000]
                        );
                        assert.strictEqual(result.ok, false, result.output);
                        assert.ok(result.output.includes("EP_BOOTLOADER_GUARD_ERROR"), result.output);
                    }

                    // Empty sector output with protected bootloader -> FAIL SAFE!
                    const emptySecRes = await runLiveOpenOcdGuard(
                        probed.path,
                        f4Banks,
                        "{# no sector lines}",
                        [[0x08010000, 0x08014000]],
                        [0x08000000, 0x08010000]
                    );
                    assert.strictEqual(emptySecRes.ok, false);
                    assert.ok(emptySecRes.output.includes("EP_BOOTLOADER_GUARD_ERROR"), emptySecRes.output);
                }
            );
        }

        console.log("deployment-openocd-probers tests passed");
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
