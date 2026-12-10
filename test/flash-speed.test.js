"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { loadModule } = require("./helpers/load-module");
const { minimalElf } = require("./helpers/elf-fixture");
const { scenario } = require("./helpers/scenario");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const {
    FLASH_SPEED_KHZ,
    CMSIS_DAP_HID_FLASH_SPEED_KHZ,
    NEAR_DAP_FLASH_SPEED_KHZ,
    flashSpeedKhz,
    flashTimeoutMs,
    flashBridgeTimeoutMs,
    effectiveFlashDiagnosticLines,
    buildFlashProgramCommand,
    buildDownloadBoostCommand,
    DOWNLOAD_CLOCK_RESTORE,
    flashClockTracker,
    flashPhaseFromLine,
    isTentativeFlashPhase
} = require("../src/hardware/openocdFlash");
const { buildOpenOcdConfigArgs } = require("../src/hardware/openocdLaunch");
const { diagnoseOpenOcdFailure } = require("../src/hardware/openocdDiagnostics");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { AgentFlashService } = require("../src/services/agentFlashService");
const { runOpenOcdOnce } = require("../src/services/openocdExec");
const { parseLine } = require("../src/openocdRunner");

function speedPolicy() {
    assert.strictEqual(flashSpeedKhz({ probe: "stlink.cfg" }), FLASH_SPEED_KHZ.stlink);
    assert.strictEqual(flashSpeedKhz({ probe: "jlink.cfg" }), FLASH_SPEED_KHZ.jlink);
    assert.strictEqual(flashSpeedKhz({ probe: "cmsis-dap.cfg" }), FLASH_SPEED_KHZ["cmsis-dap"]);
    assert.strictEqual(CMSIS_DAP_HID_FLASH_SPEED_KHZ, 4000);
    assert.strictEqual(flashSpeedKhz({ probe: "cmsis-dap.cfg", adapterBackend: "hid" }), CMSIS_DAP_HID_FLASH_SPEED_KHZ);
    assert.strictEqual(
        flashSpeedKhz({ probe: "custom-dap.cfg", profile: { family: "cmsis-dap", backend: "hid" } }),
        CMSIS_DAP_HID_FLASH_SPEED_KHZ
    );
    assert.strictEqual(flashSpeedKhz({ probe: "cmsis-dap.cfg", adapterBackend: "hid", adapterSpeedKhz: 1800 }), 1800);
    assert.strictEqual(flashSpeedKhz({ probe: "cmsis-dap.cfg", backendKind: "tcp" }), 0);
    assert.strictEqual(flashSpeedKhz({ probe: "cmsis-dap.cfg", profile: { family: "cmsis-dap", kind: "tcp" } }), 0);
    assert.strictEqual(
        flashSpeedKhz({ probe: "stlink.cfg", profile: { family: "stlink", backend: "tcp", kind: "tcp" } }),
        0
    );
    assert.strictEqual(flashSpeedKhz({ probe: "cmsis-dap.cfg", backendKind: "tcp", adapterSpeedKhz: 2000 }), 2000);
    assert.strictEqual(NEAR_DAP_FLASH_SPEED_KHZ, 8000);
    assert.strictEqual(
        flashSpeedKhz({
            probe: "cmsis-dap-tcp.cfg",
            backendKind: "tcp",
            allowFlashSpeedBoost: true,
            flashSpeedKhz: NEAR_DAP_FLASH_SPEED_KHZ
        }),
        8000
    );
    assert.strictEqual(
        flashSpeedKhz({
            probe: "cmsis-dap-tcp.cfg",
            backendKind: "tcp",
            allowFlashSpeedBoost: true,
            flashSpeedKhz: NEAR_DAP_FLASH_SPEED_KHZ,
            adapterSpeedKhz: 2000
        }),
        2000
    );
    assert(
        buildFlashProgramCommand('"fw.elf"', NEAR_DAP_FLASH_SPEED_KHZ, undefined, { allowHighRtt: true }).includes(
            "_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid 1"
        )
    );
    assert(
        buildDownloadBoostCommand(NEAR_DAP_FLASH_SPEED_KHZ, { allowHighRtt: true }).includes(
            "_ep_flash_boost 8000 ::_ep_download_cpuid 1"
        )
    );
    const tcpArgs = buildOpenOcdConfigArgs(
        {
            scriptsRoot: "/scripts",
            probePath: "/scripts/interface/cmsis-dap-tcp.cfg",
            targetPath: "/scripts/target/stm32h7x.cfg"
        },
        "swd",
        {
            probe: "cmsis-dap-tcp.cfg",
            cmsisDapTcp: { host: "127.0.0.1", port: 4441, minTimeoutMs: 400 },
            resetConfig: "none"
        }
    );
    assert.ok(tcpArgs.includes("cmsis-dap tcp host 127.0.0.1"));
    assert.ok(tcpArgs.includes("cmsis-dap tcp port 4441"));
    assert.ok(tcpArgs.includes("cmsis-dap tcp min_timeout 400"));
    assert.ok(tcpArgs.includes("reset_config none"));
    for (const badTcp of [
        { host: "127.0.0.1; shutdown", port: 4441 },
        { host: "127.0.0.1", port: 0 },
        { host: "127.0.0.1", port: 4441, minTimeoutMs: 99999 }
    ]) {
        assert.throws(
            () =>
                buildOpenOcdConfigArgs({ scriptsRoot: "/scripts", probePath: "/p.cfg", targetPath: "/t.cfg" }, "swd", {
                    cmsisDapTcp: badTcp
                }),
            { code: "OPENOCD_TCP_INVALID" }
        );
    }
    assert.throws(
        () =>
            buildOpenOcdConfigArgs({ scriptsRoot: "/scripts", probePath: "/p.cfg", targetPath: "/t.cfg" }, "swd", {
                resetConfig: "srst_only; shutdown"
            }),
        { code: "OPENOCD_RESET_CONFIG_INVALID" }
    );
    assert.strictEqual(flashTimeoutMs({ probe: "cmsis-dap.cfg" }), 120000);
    assert.strictEqual(flashTimeoutMs({ probe: "cmsis-dap.cfg", backendKind: "tcp" }), 240000);
    assert.strictEqual(flashBridgeTimeoutMs({ probe: "cmsis-dap.cfg" }), 150000);
    assert.strictEqual(flashBridgeTimeoutMs({ probe: "cmsis-dap.cfg", backendKind: "tcp" }), 270000);
    const boostCmd = buildDownloadBoostCommand(4000);
    assert(boostCmd.includes("EP_FLASH_STAGE=program_boost"));
    assert(
        boostCmd.indexOf("echo EP_FLASH_STAGE=program_boost") < boostCmd.indexOf("_ep_flash_set_speed $khz"),
        "program_boost stage marker must precede the raised-clock switch and CPUID checks"
    );
    assert(
        boostCmd.includes("return [_ep_flash_abort_boost $base $expected]") &&
            boostCmd.includes("EP_FLASH_STAGE=speed_fallback") &&
            boostCmd.includes('echo "Error: $_ep_err"') &&
            boostCmd.includes("echo EP_FLASH_STAGE=program; return 0"),
        "restoring to base clock inside boost must transition cleanly out of program_boost"
    );
    assert(
        buildDownloadBoostCommand(2000, { explicitSpeed: true }).includes("_ep_flash_boost 2000 ::_ep_download_cpuid 1")
    );
    assert(
        buildFlashProgramCommand('"fw.elf"', 2000, undefined, { explicitSpeed: true }).includes(
            "_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid 1"
        )
    );
    assert(DOWNLOAD_CLOCK_RESTORE.includes("EP_FLASH_STAGE=program"));
    assert(DOWNLOAD_CLOCK_RESTORE.includes("EP_DOWNLOAD_RESTORED"));
    assert.strictEqual(flashSpeedKhz({ probe: "custom.cfg", profile: { family: "stlink" } }), 24000);
    // An explicit setting is the programming clock; unknown adapters keep the script clock.
    assert.strictEqual(flashSpeedKhz({ probe: "stlink.cfg", adapterSpeedKhz: 1800 }), 1800);
    assert.strictEqual(flashSpeedKhz({ probe: "ftdi/olimex-arm-usb-ocd-h.cfg" }), 0);
    assert.strictEqual(flashSpeedKhz({ probe: "xds110.cfg" }), 0);
    assert.throws(() => flashSpeedKhz({ probe: "stlink.cfg", adapterSpeedKhz: -1 }), {
        code: "ADAPTER_SPEED_INVALID"
    });
}

function command() {
    const word = '"C:/a b/fw.elf"';
    const boosted = buildFlashProgramCommand(word, 24000);
    // OpenOCD's own program flow, events and verification stay in charge.
    assert(boosted.includes("program $file verify reset exit"));
    assert(boosted.includes("upcall reset") && boosted.includes("upcall flash"));
    assert(!boosted.includes("verify_image_checksum"), "flashing must not pre-check to skip an identical image");
    assert(!boosted.includes("EP_FLASH_STAGE=unchanged"));
    assert(boosted.includes("set ::_ep_flash_khz 24000;"));
    assert(boosted.includes("set ::_ep_flash_base [_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid]"));
    // A fast write is checked once, by OpenOCD's verify_image; its failure triggers the slow retry.
    assert(boosted.includes("local proc verify_image") && boosted.includes("upcall flash write_image erase {*}$args"));
    assert(boosted.includes("{cortex_m hla_target}") && boosted.includes("{swd hla_swd dapdirect_swd}"));
    assert(boosted.includes("read_memory 0xE000ED00 32 1"));
    assert(boosted.includes("$_ep_i < 3"), "boost must verify three consecutive CPUID reads");
    assert(boosted.includes("lsort -real $_ep_times"), "boost must take median of 3 baseline RTT samples");
    assert(boosted.includes("$_ep_us >= 3000"), "boost must skip high-RTT links");
    assert(boosted.includes("arp_examine"), "boost failure and slow fallback must re-examine target");
    assert(boosted.includes("capture [list adapter speed $khz]"));
    assert(boosted.includes("Unable to set adapter speed"));
    assert(boosted.includes("hid_(write|read_timeout)"));
    assert(boosted.includes("echo EP_FLASH_STAGE=speed_fallback; if {[catch {_ep_flash_restore $::_ep_flash_base"));
    assert(boosted.includes("$restored != $base") && boosted.includes("Could not verify CPUID at the base SWD clock"));
    assert(boosted.endsWith(`_ep_flash_program ${word}`));
    assert(buildFlashProgramCommand(word).includes("set ::_ep_flash_khz 0;"));
    for (const value of [-1, 1.5, "8000; shutdown", "[exit]"])
        assert.throws(() => buildFlashProgramCommand(word, value), { code: "ADAPTER_SPEED_INVALID" });

    for (const phase of ["program", "program_boost", "verify", "verify_boost", "speed_fallback"])
        assert.strictEqual(flashPhaseFromLine(`EP_FLASH_STAGE=${phase}`), phase);
    assert.strictEqual(flashPhaseFromLine("EP_FLASH_STAGE=other", "init"), "init");
    assert(["program_boost", "verify_boost"].every(isTentativeFlashPhase));
    assert(!isTentativeFlashPhase("program") && !isTentativeFlashPhase("speed_fallback"));

    assert.deepStrictEqual(
        [parseLine("EP_FLASH_STAGE=program"), parseLine("EP_FLASH_STAGE=program_boost")],
        [null, null]
    );
    assert.strictEqual(parseLine("EP_FLASH_STAGE=speed_fallback").key, "run.speedFallback");
    assert.deepStrictEqual(parseLine("EP_FLASH_SPEED=24000").params, { clock: "24000 kHz" });

    // J-Link logs its clamp before the marker; the clamped value is the effective clock.
    const jlink = flashClockTracker();
    assert.strictEqual(jlink("Info : Reduced speed from 15000 kHz to 12000 kHz (maximum)."), 0);
    assert.strictEqual(jlink("EP_FLASH_SPEED=15000"), 12000);
    assert.strictEqual(flashClockTracker()("EP_FLASH_SPEED=24000"), 24000);
}

function loadRunner(output, exitCode) {
    const spawned = [];
    const overrides = {
        "./openocdScripts": {
            ...require("../src/openocdScripts"),
            resolveOpenOcdLaunch: () => ({
                executable: "fake",
                probePath: "/interface/stlink.cfg",
                targetPath: "/target/stm32h7x.cfg",
                scriptsRoot: "/scripts",
                cwd: "/scripts"
            })
        },
        child_process: {
            spawn: (_file, args) => {
                const child = new EventEmitter();
                child.stdout = new PassThrough();
                child.stderr = new PassThrough();
                child.exitCode = null;
                child.signalCode = null;
                child.kill = () => {};
                spawned.push(args);
                setImmediate(() => {
                    child.stderr.end(output.join("\n") + "\n");
                    child.stdout.end();
                    setTimeout(() => {
                        child.exitCode = exitCode;
                        child.emit("close", exitCode);
                    }, 5);
                });
                return child;
            }
        }
    };
    const runner = loadModule("src/openocdRunner.js", overrides);
    const written = [];
    const vscode = {
        EventEmitter: class {
            fire(text) {
                written.push(text);
            }
        },
        window: { createTerminal: () => ({ show() {}, dispose() {} }) }
    };
    return { run: runner.runOpenOcd, vscode, spawned, written };
}

const options = { executable: "fake", elf: "/fw.elf", probe: "stlink.cfg", target: "stm32h7x.cfg" };

async function normalRun() {
    const runner = loadRunner(
        [
            "EP_FLASH_STAGE=init",
            "EP_FLASH_STAGE=reset_init",
            "** Programming Started **",
            "EP_FLASH_STAGE=program",
            "wrote 1024 bytes from file /snapshot/firmware.elf in 0.100s (10.000 KiB/s)",
            "** Programming Finished **",
            "** Verify Started **",
            "** Verified OK **",
            "** Resetting Target **"
        ],
        0
    );
    const events = [];
    const result = await runner.run(
        runner.vscode,
        { ...options, elf: "/snapshot/firmware.elf", originalElf: "C:\\build\\测试固件 v2.elf" },
        (event) => events.push(event)
    );
    assert.strictEqual(result.unchanged, false);
    assert(runner.spawned[0].some((arg) => arg.includes("set ::_ep_flash_khz 24000;")));
    const program = runner.spawned[0].find((arg) => arg.includes("_ep_flash_program"));
    assert(program.endsWith('"/snapshot/firmware.elf"'));
    assert(!program.includes("测试固件"));
    assert(events.some((event) => event.stage === "program" && event.bytes === 1024));
    assert.deepStrictEqual(
        events
            .filter((event) => ["run.verifyStart", "run.verifyOk", "run.resetTarget"].includes(event.key))
            .map(({ stage, key }) => [stage, key]),
        [
            ["verify", "run.verifyStart"],
            ["verify", "run.verifyOk"],
            ["reset_run", "run.resetTarget"]
        ]
    );
    assert.strictEqual(events.at(-1).key, "run.downloadSuccess");
    const output = runner.written.join("");
    assert.match(output, /→ 开始校验固件[^\r\n]*\r\n[^\r\n]*✓ 固件校验通过[^\r\n]*\r\n→ 正在复位目标芯片/);
    assert.doesNotMatch(output, /Verify Started|Resetting Target|\*\*/);
    assert.match(output, /固件 C:\/build\/测试固件 v2\.elf/);
    assert.match(output, /固件下载并校验成功[^\r\n]*\r\n {2}固件 测试固件 v2\.elf/);
    assert(!output.includes("/snapshot/firmware.elf"));
}

async function fallbackRun() {
    const runner = loadRunner(
        [
            "Info : clock speed 4000 kHz",
            "EP_FLASH_STAGE=reset_init",
            "** Programming Started **",
            "Info : Reduced speed from 24000 kHz to 12000 kHz (maximum).",
            "EP_FLASH_SPEED=24000",
            "EP_FLASH_STAGE=program_boost",
            "** Programming Finished **",
            "** Verify Started **",
            "EP_FLASH_STAGE=verify_boost",
            "Error: checksum mismatch - attempting binary compare",
            "EP_FLASH_STAGE=speed_fallback",
            "EP_FLASH_STAGE=reset_init",
            "EP_FLASH_STAGE=program",
            "EP_FLASH_STAGE=verify",
            "** Verified OK **"
        ],
        0
    );
    const events = [];
    const result = await runner.run(runner.vscode, options, (event) => events.push(event));
    // Failures at the raised clock are not reported as errors after a successful retry.
    assert(!events.some((event) => event.level === "error"));
    assert.deepStrictEqual(
        { unchanged: result.unchanged, flashClock: result.flashClock, speedFallback: result.speedFallback },
        { unchanged: false, flashClock: "12000 kHz", speedFallback: true }
    );
    assert.strictEqual(events.at(-1).key, "run.downloadSuccess");
    assert(runner.written.some((text) => text.includes("已降速重烧")));
    assert(runner.written.some((text) => text.includes("  固件 fw.elf")));
}

async function failedFallbackRun() {
    assert.deepStrictEqual(
        effectiveFlashDiagnosticLines([
            "EP_FLASH_STAGE=program_boost",
            "Error: CMSIS-DAP command mismatch",
            "EP_FLASH_STAGE=speed_fallback",
            "EP_FLASH_STAGE=program",
            "Error: flash write failed"
        ]),
        ["EP_FLASH_STAGE=speed_fallback", "EP_FLASH_STAGE=program", "Error: flash write failed"]
    );
    const programExitTrailer = [
        "** Programming Failed **",
        "shutdown command invoked",
        "embedded:startup.tcl:1893: Error:",
        "Traceback (most recent call last):",
        ", in _ep_flash_program",
        "program fw.elf verify reset exit",
        'File "embedded:startup.tcl", line 1961, in program',
        "program_error {** Programming Failed **} 1",
        'File "embedded:startup.tcl", line 1893, in program_error',
        "shutdown error"
    ];
    assert.deepStrictEqual(
        effectiveFlashDiagnosticLines([
            "EP_FLASH_STAGE=program_boost",
            "EP_FLASH_STAGE=speed_fallback",
            "Error: Could not verify CPUID at the base SWD clock",
            ...programExitTrailer
        ]),
        ["EP_FLASH_STAGE=speed_fallback", "Error: Could not verify CPUID at the base SWD clock"]
    );
    const verifySummaryExitLines = effectiveFlashDiagnosticLines([
        "EP_FLASH_STAGE=verify_boost",
        "EP_FLASH_STAGE=speed_fallback",
        "Error: Could not verify CPUID at the base SWD clock",
        "** Verify Failed **",
        ...programExitTrailer.slice(1)
    ]);
    assert.deepStrictEqual(verifySummaryExitLines, [
        "EP_FLASH_STAGE=speed_fallback",
        "Error: Could not verify CPUID at the base SWD clock"
    ]);
    const verifySummaryDiagnosis = diagnoseOpenOcdFailure(verifySummaryExitLines, {
        probe: "cmsis-dap.cfg",
        exitCode: 1
    });
    assert.strictEqual(verifySummaryDiagnosis.stage, "speed_fallback");
    assert.notStrictEqual(verifySummaryDiagnosis.code, "FLASH_VERIFY_FAILED");
    assert.match(verifySummaryDiagnosis.message, /Could not verify CPUID at the base SWD clock/);

    const realVerifyFailureLines = effectiveFlashDiagnosticLines([
        "EP_FLASH_STAGE=verify_boost",
        "EP_FLASH_STAGE=speed_fallback",
        "EP_FLASH_STAGE=reset_init",
        "EP_FLASH_STAGE=program",
        "EP_FLASH_STAGE=verify",
        "diff 0 address 0x08000000. Was 0xff instead of 0x00",
        "** Verify Failed **",
        ...programExitTrailer.slice(1)
    ]);
    assert(realVerifyFailureLines.includes("** Verify Failed **"));
    const realVerifyDiagnosis = diagnoseOpenOcdFailure(realVerifyFailureLines, {
        probe: "cmsis-dap.cfg",
        exitCode: 1
    });
    assert.strictEqual(realVerifyDiagnosis.stage, "verify");
    assert.strictEqual(realVerifyDiagnosis.code, "FLASH_VERIFY_FAILED");

    const infoOnlyBeforeSummary = effectiveFlashDiagnosticLines([
        "EP_FLASH_STAGE=speed_fallback",
        "EP_FLASH_STAGE=program",
        "Info : clock speed 2000 kHz",
        ...programExitTrailer
    ]);
    assert(infoOnlyBeforeSummary.includes("** Programming Failed **"));

    const restoreFailureLines = [
        "EP_FLASH_STAGE=program_boost",
        "Error: CMSIS-DAP command mismatch",
        "EP_FLASH_STAGE=speed_fallback",
        "Error: Could not verify CPUID at the base SWD clock",
        ...programExitTrailer
    ];
    const restoreFailedRunner = loadRunner(restoreFailureLines, 1);
    await assert.rejects(
        restoreFailedRunner.run(restoreFailedRunner.vscode, options, () => {}),
        (error) => {
            assert.strictEqual(error.stage, "speed_fallback");
            assert.strictEqual(error.code, "OPENOCD_START_FAILED");
            assert.match(error.message, /Could not verify CPUID at the base SWD clock/);
            assert.doesNotMatch(error.message, /shutdown error/);
            assert(error.details.openocdTail.includes("Error: Could not verify CPUID at the base SWD clock"));
            return true;
        }
    );
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-flash-agent-fallback-"));
    try {
        const elf = path.join(root, "fw.elf");
        const data = minimalElf();
        await fs.writeFile(elf, data);
        const elfSha256 = crypto.createHash("sha256").update(data).digest("hex");
        const service = new AgentFlashService({
            getConfig: () => ({ openocdPath: process.execPath }),
            coordinator: new ProbeCoordinator(),
            authorization: new FlashAuthorization(),
            isDebugActive: () => false,
            resolveLaunch: (executable) => ({ executable, scriptsRoot: root, cwd: root }),
            check: async () => ({ compatible: true, version: "0.12.0" }),
            prepare: async (request) => ({ ...request, transport: "swd" }),
            run: (execOptions) =>
                runOpenOcdOnce({
                    ...execOptions,
                    spawnImpl: () => {
                        const child = new EventEmitter();
                        child.stdout = new PassThrough();
                        child.stderr = new PassThrough();
                        child.kill = () => {};
                        setImmediate(() => {
                            child.stderr.end(restoreFailureLines.join("\n") + "\n");
                            child.stdout.end();
                            setTimeout(() => child.emit("close", 1), 5);
                        });
                        return child;
                    }
                })
        });
        const confirmed = await service.authorize({
            elf,
            elfSha256,
            probe: "cmsis-dap.cfg",
            target: "stm32h7x.cfg"
        });
        const agentResult = await service.execute({
            elf,
            elfSha256,
            probe: "cmsis-dap.cfg",
            target: "stm32h7x.cfg",
            confirmationId: confirmed.confirmationId
        });
        assert.strictEqual(agentResult.verified, false);
        assert.strictEqual(agentResult.diagnostic.stage, "speed_fallback");
        assert.strictEqual(agentResult.diagnostic.code, "OPENOCD_START_FAILED");
        assert.match(agentResult.diagnostic.message, /Could not verify CPUID at the base SWD clock/);
        assert.match(agentResult.detail, /Could not verify CPUID at the base SWD clock/);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
    const runner = loadRunner(
        [
            "EP_FLASH_STAGE=program_boost",
            "Error: CMSIS-DAP command mismatch",
            "Error: Failed to write memory at 0x08000000",
            "EP_FLASH_STAGE=speed_fallback",
            "EP_FLASH_STAGE=program",
            "Error: flash write failed"
        ],
        1
    );
    const events = [];
    await assert.rejects(
        runner.run(runner.vscode, options, (event) => events.push(event)),
        (error) => {
            assert.strictEqual(error.stage, "program");
            assert.strictEqual(
                error.code,
                "FLASH_WRITE_FAILED",
                "post-fallback diagnosis must not be shadowed by boost-phase errors"
            );
            return true;
        }
    );
    assert.deepStrictEqual(
        events.filter((event) => event.level === "error").map((event) => event.message),
        ["flash write failed"]
    );
}

async function tcpDrainFilterRun() {
    // Windows cmsis_dap_tcp startup flush emits pairs of `CMSIS-DAP: error reading header` + `WSAGetLastError==10035`.
    // Those must not spam red errors in the download terminal or pollute progress events.
    const cleanRunner = loadRunner(
        [
            "EP_FLASH_STAGE=init",
            "Info : CMSIS-DAP: Connecting to 127.0.0.1:50000 using TCP backend",
            "Error: CMSIS-DAP: error reading header",
            "Error: Error on socket 'peek_socket': WSAGetLastError==10035, message: 无法立即完成一个非阻止性套接字操作。",
            "Error: CMSIS-DAP: error reading header",
            "Error: Error on socket 'peek_socket': WSAGetLastError==10035, message: A non-blocking socket operation could not be completed immediately.",
            "EP_FLASH_STAGE=reset_init",
            "EP_FLASH_SPEED=8000",
            "EP_FLASH_STAGE=program_boost",
            "wrote 65536 bytes from file /fw.elf in 0.800s (80.000 KiB/s)",
            "** Verified OK **"
        ],
        0
    );
    const events = [];
    const result = await cleanRunner.run(cleanRunner.vscode, options, (event) => events.push(event));
    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.flashClock, "8000 kHz");
    assert.deepStrictEqual(
        events.filter((e) => e.level === "error"),
        [],
        "benign Windows peek_socket 10035 drain pairs must be suppressed"
    );
    const output = cleanRunner.written.join("");
    assert(!output.includes("error reading header"));
    assert(!output.includes("10035"));

    // Real TCP disconnect (WSAGetLastError==10054) must still surface both lines as errors.
    const brokenRunner = loadRunner(
        [
            "EP_FLASH_STAGE=init",
            "Error: CMSIS-DAP: error reading header",
            "Error: Error on socket 'peek_socket': WSAGetLastError==10054, message: Connection reset by peer."
        ],
        1
    );
    const brokenEvents = [];
    await assert.rejects(brokenRunner.run(brokenRunner.vscode, options, (event) => brokenEvents.push(event)));
    assert.ok(brokenEvents.some((e) => e.level === "error" && e.message.includes("error reading header")));
    assert.ok(brokenEvents.some((e) => e.level === "error" && e.message.includes("10054")));
}

(async () => {
    speedPolicy();
    await scenario("Always generate a normal erase, write, verify and reset command", command);
    await scenario("Report a completed firmware write through the sidebar runner", normalRun);
    await fallbackRun();
    await failedFallbackRun();
    await scenario(
        "Suppress benign Windows cmsis_dap_tcp peek_socket 10035 drain while keeping real errors",
        tcpDrainFilterRun
    );
    console.log("Flash clock policy, mandatory programming and speed fallback tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
