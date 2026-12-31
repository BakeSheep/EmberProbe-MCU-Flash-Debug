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
const { FLASH_SPEED_KHZ, flashSpeedKhz, effectiveFlashDiagnosticLines } = require("../src/hardware/openocdFlash");
const { diagnoseOpenOcdFailure } = require("../src/hardware/openocdDiagnostics");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { AgentFlashService } = require("../src/services/agentFlashService");
const { runOpenOcdOnce } = require("../src/services/openocdExec");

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

(async () => {
    await fallbackRun();
    await failedFallbackRun();
    await scenario(
        "Bridged flash policies require a verified bridged TCP connection and leave USB untouched",
        async () => {
            // Mistaken allowFlashSpeedBoost on USB probes keeps normal USB speeds.
            assert.strictEqual(
                flashSpeedKhz({ probe: "stlink.cfg", allowFlashSpeedBoost: true, flashSpeedKhz: 8000 }),
                FLASH_SPEED_KHZ.stlink
            );
            assert.strictEqual(
                flashSpeedKhz({ probe: "jlink.cfg", allowFlashSpeedBoost: true, flashSpeedKhz: 8000 }),
                FLASH_SPEED_KHZ.jlink
            );
            assert.strictEqual(
                flashSpeedKhz({ probe: "cmsis-dap.cfg", allowFlashSpeedBoost: true, flashSpeedKhz: 8000 }),
                FLASH_SPEED_KHZ["cmsis-dap"]
            );
            // Bare backendKind: "tcp" without valid cmsisDapTcp does not enable bridged boost.
            assert.strictEqual(
                flashSpeedKhz({
                    probe: "cmsis-dap.cfg",
                    backendKind: "tcp",
                    allowFlashSpeedBoost: true,
                    flashSpeedKhz: 8000
                }),
                0
            );
            // Verified bridged TCP enables explicit flashSpeedKhz boost.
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

            // Mistaken bridged flags on ordinary USB runOpenOcd keep -work-area-backup 1 and normal USB speed/args.
            const usbRunner = loadRunner(["** Programming Started **", "** Verified OK **"], 0);
            await usbRunner.run(
                usbRunner.vscode,
                {
                    ...options,
                    allowFlashSpeedBoost: true,
                    flashSpeedKhz: 8000,
                    allowHighRtt: true,
                    skipWorkAreaBackup: true,
                    resetConfig: "none",
                    cmsisDapTcp: { host: "127.0.0.1", port: 5511 }
                },
                () => {}
            );
            const usbArgs = usbRunner.spawned[0];
            assert.ok(
                usbArgs.includes("foreach _ep_target [target names] { $_ep_target configure -work-area-backup 1 }")
            );
            assert.strictEqual(
                usbArgs.some((arg) => /cmsis-dap tcp|reset_config/.test(arg)),
                false
            );
            const usbProgram = usbArgs.find((arg) => arg.includes("_ep_flash_program"));
            assert.ok(usbProgram.includes("set ::_ep_flash_khz 24000;"));
            assert.ok(usbProgram.includes("[_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid]"));

            // Verified bridged TCP runOpenOcd enables opt-in skipWorkAreaBackup, boost, allowHighRtt, and resetConfig.
            const bridgedSpawned = [];
            const bridgedRunner = loadModule("src/openocdRunner.js", {
                "./openocdScripts": {
                    ...require("../src/openocdScripts"),
                    resolveOpenOcdLaunch: () => ({
                        executable: "fake",
                        probePath: "/interface/cmsis-dap-tcp.cfg",
                        targetPath: "/target/stm32h7x.cfg",
                        scriptsRoot: "/scripts",
                        cwd: "/scripts"
                    })
                },
                child_process: {
                    spawn: (_file, args) => {
                        bridgedSpawned.push(args);
                        const child = new EventEmitter();
                        child.stdout = new PassThrough();
                        child.stderr = new PassThrough();
                        child.exitCode = null;
                        child.signalCode = null;
                        child.kill = () => {};
                        setImmediate(() => {
                            child.stderr.end("** Verified OK **\n");
                            child.stdout.end();
                            setTimeout(() => {
                                child.exitCode = 0;
                                child.emit("close", 0);
                            }, 5);
                        });
                        return child;
                    }
                }
            });
            await bridgedRunner.runOpenOcd(
                usbRunner.vscode,
                {
                    executable: "fake",
                    elf: "/fw.elf",
                    probe: "cmsis-dap-tcp.cfg",
                    target: "stm32h7x.cfg",
                    backendKind: "tcp",
                    cmsisDapTcp: { host: "127.0.0.1", port: 5511, minTimeoutMs: 6000 },
                    resetConfig: "none",
                    allowFlashSpeedBoost: true,
                    flashSpeedKhz: 8000,
                    allowHighRtt: true,
                    skipWorkAreaBackup: true
                },
                () => {}
            );
            const bridgedArgs = bridgedSpawned[0];
            assert.ok(!bridgedArgs.some((arg) => arg.includes("-work-area-backup 1")));
            assert.ok(bridgedArgs.includes("cmsis-dap tcp host 127.0.0.1"));
            assert.ok(bridgedArgs.includes("reset_config none"));
            const bridgedProgram = bridgedArgs.find((arg) => arg.includes("_ep_flash_program"));
            assert.ok(bridgedProgram.includes("set ::_ep_flash_khz 8000;"));
            assert.ok(bridgedProgram.includes("[_ep_flash_boost $::_ep_flash_khz ::_ep_flash_cpuid 1]"));
        }
    );
    console.log("Flash clock policy, mandatory programming and speed fallback tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
