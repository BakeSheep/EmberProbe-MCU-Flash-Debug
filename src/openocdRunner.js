"use strict";
const { spawn } = require("child_process");
const { createLineDecoder } = require("./toolOutput");
const { buildOpenOcdConfigArgs, isSafeCfgPath, openOcdEnvironment, resolveOpenOcdLaunch } = require("./openocdScripts");
const {
    buildFlashProgramCommand,
    requiresFlashBounds,
    flashClockTracker,
    flashPhaseFromLine,
    flashSpeedKhz,
    flashTimeoutMs,
    effectiveFlashDiagnosticLines,
    isTentativeFlashPhase
} = require("./hardware/openocdFlash");
const { withTargetCheck, targetCheckMonitor } = require("./chip/targetIdentity");
const { imageRanges } = require("./services/flashImageBounds");

// Configuration path allowlist: safe relative paths inside scripts, such as geehy/apm32f4x.cfg.
function isSafeCfg(name) {
    return isSafeCfgPath(name);
}

// Double-quoted Tcl strings still expand $variables and [commands], so paths are escaped character by character.
function quoteTclWord(value) {
    const escaped = String(value)
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\$/g, "\\$")
        .replace(/\[/g, "\\[")
        .replace(/\]/g, "\\]")
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n");
    return `"${escaped}"`;
}

function parseLine(line) {
    const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!clean) return null;
    const phase = flashPhaseFromLine(clean, "");
    let match;
    if (phase === "speed_fallback")
        return {
            stage: "adapter",
            level: "info",
            message: "高速烧录未通过，降回原时钟重新烧录",
            key: "run.speedFallback"
        };
    if ((match = clean.match(/^EP_FLASH_SPEED=(\d+)$/)))
        return {
            stage: "adapter",
            level: "info",
            message: `烧录时钟 ${match[1]} kHz`,
            key: "run.flashClock",
            params: { clock: `${match[1]} kHz` },
            flashClock: `${match[1]} kHz`
        };
    if (["program", "program_boost", "verify", "verify_boost"].includes(phase) && /EP_FLASH_STAGE=/.test(clean))
        return null;
    if (phase && /EP_FLASH_STAGE=/.test(clean)) return { stage: phase, level: "info", message: clean };
    if (phase === "verify") return { stage: phase, level: "info", message: "开始校验固件", key: "run.verifyStart" };
    if (phase === "reset_run")
        return { stage: phase, level: "info", message: "正在复位目标芯片", key: "run.resetTarget" };
    if (/open on-chip debugger/i.test(clean)) return { stage: "start", level: "info", message: clean };
    if (/CMSIS-DAP|ST-?LINK|J-?Link|DAPLink/i.test(clean) && /Info\s*:/i.test(clean))
        return { stage: "probe", level: "info", message: clean.replace(/^.*?Info\s*:\s*/i, "") || clean };
    // Adapter clock: "Info : clock speed 1800 kHz" / "adapter speed: 2000 kHz"
    if ((match = clean.match(/(?:clock speed|adapter speed:?)\s*([\d.]+\s*k?hz)/i)))
        return {
            stage: "adapter",
            level: "info",
            message: `适配器时钟 ${match[1]}`,
            key: "run.adapterClock",
            params: { clock: match[1] },
            clock: match[1]
        };
    // Target voltage: "Info : Target voltage: 3.239000" (about 0 means the target board is unpowered)
    const volts = parseTargetVoltage(clean);
    if (volts !== null) {
        return {
            stage: "voltage",
            level: volts > 0.5 ? "info" : "error",
            message:
                volts > 0.5
                    ? `目标电压 ${volts.toFixed(2)} V`
                    : `参考电压异常（${volts.toFixed(2)} V），请核对供电、VTref 接线与探针测量能力`,
            key: volts > 0.5 ? "run.voltage" : "run.voltageLow",
            params: { volts: volts.toFixed(2) },
            volts
        };
    }
    // Chip/device identity: "Info : device id = 0x10076413" / "Info : Device: STM32F40x"
    if ((match = clean.match(/device id\s*=\s*(0x[0-9a-f]+)(?:\s*\((AT32[^)]+)\))?/i)))
        return {
            stage: "chip",
            level: "info",
            message: match[2] ? `器件 ID ${match[1]}（${match[2]}）` : `器件 ID ${match[1]}`,
            key: "run.deviceId",
            params: { id: match[1] },
            deviceId: match[1],
            chip: match[2] || ""
        };
    if ((match = clean.match(/\bDevice:\s*(.+)$/i)))
        return {
            stage: "chip",
            level: "info",
            message: `识别芯片 ${match[1].trim()}`,
            key: "run.chip",
            params: { chip: match[1].trim() },
            chip: match[1].trim()
        };
    // Flash size: "Info : flash size = 1024 kbytes" / "Info : Flash size = 1024 KiB"
    if ((match = clean.match(/flash size\s*=\s*([\d.]+\s*(?:k?bytes?|kib))/i)))
        return {
            stage: "flash",
            level: "info",
            message: `Flash 容量 ${match[1]}`,
            key: "run.flash",
            params: { size: match[1] },
            flashSize: match[1]
        };
    if (/target halted|hardware breakpoints|cortex_m reset_config/i.test(clean))
        return { stage: "target", level: "info", message: clean.replace(/^.*?Info\s*:\s*/i, "") || clean };
    if (/programming started/i.test(clean))
        return { stage: "program", level: "info", message: "开始写入固件", key: "run.programStart" };
    if ((match = clean.match(/wrote\s+(\d+)\s+bytes.*?in\s+([\d.]+)s(?:\s*\(([^)]+)\))?/i)))
        return {
            stage: "program",
            level: "success",
            message: `已写入 ${match[1]} bytes（${match[2]}s${match[3] ? `，${match[3]}` : ""}）`,
            key: match[3] ? "run.wrote" : "run.wroteNoSpeed",
            params: { bytes: Number(match[1]), seconds: Number(match[2]), speed: match[3] || "" },
            bytes: Number(match[1]),
            seconds: Number(match[2]),
            speed: match[3] || ""
        };
    if (/verified\s+OK/i.test(clean))
        return { stage: "verify", level: "success", message: "固件校验通过", key: "run.verifyOk" };
    if ((match = clean.match(/verified\s+(\d+)\s+bytes.*?in\s+([\d.]+)s(?:\s*\(([^)]+)\))?/i)))
        return {
            stage: "verify",
            level: "success",
            message: `已校验 ${match[1]} bytes（${match[2]}s${match[3] ? `，${match[3]}` : ""}）`,
            key: match[3] ? "run.verified" : "run.verifiedNoSpeed",
            params: { bytes: Number(match[1]), seconds: Number(match[2]), speed: match[3] || "" },
            bytes: Number(match[1]),
            seconds: Number(match[2]),
            speed: match[3] || ""
        };
    // OpenOCD prints "shutdown command invoked" on failure too, so completion is judged only by the exit code. "Info :
    // Unable to ..." may just be a normal hint such as a speed reduction; non-Info lines still match common failure
    // patterns.
    if ((match = clean.match(/^EP_FLASH_BOUNDS_ERROR\s+(.+)$/)))
        return { stage: "error", level: "error", message: match[1] };
    const isInfo = /\bInfo\s*:/i.test(clean);
    if (
        /\bError\s*:/i.test(clean) ||
        (!isInfo &&
            /failed|unable to|no device found|libusb_open|timed out|can't find|cannot find|\bflash bank:/i.test(clean))
    ) {
        return { stage: "error", level: "error", message: clean.replace(/^.*?Error\s*:\s*/i, "") || clean };
    }
    return null;
}

const {
    diagnoseOpenOcdFailure,
    hintForErrors,
    parseTargetVoltage,
    connectionDetails,
    isCmsisDapTcpHeaderError,
    isBenignTcpPeekWouldBlock
} = require("./hardware/openocdDiagnostics");

// Reuse one terminal so downloads do not stack up new terminals
let sharedTerminal = null;
let sharedEmitter = null;
let sharedClose = null;
let sharedChild = null;
function acquireTerminal(vscode) {
    if (sharedTerminal)
        return { terminal: sharedTerminal, writeEmitter: sharedEmitter, signal: sharedClose.signal, created: false };
    const writeEmitter = new vscode.EventEmitter();
    const close = new AbortController();
    sharedEmitter = writeEmitter;
    sharedClose = close;
    sharedTerminal = vscode.window.createTerminal({
        name: "EmberProbe",
        pty: {
            onDidWrite: writeEmitter.event,
            open() {},
            close() {
                if (sharedClose !== close) return;
                const child = sharedChild;
                sharedTerminal = null;
                sharedEmitter = null;
                sharedClose = null;
                close.abort(
                    Object.assign(new Error("The download terminal was closed"), { code: "DOWNLOAD_CANCELLED" })
                );
                if (child && child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
            }
        }
    });
    return { terminal: sharedTerminal, writeEmitter, signal: close.signal, created: true };
}
function runOpenOcd(vscode, options, onProgress) {
    if (sharedChild && sharedChild.exitCode == null && sharedChild.signalCode == null) {
        return Promise.reject(
            Object.assign(new Error("OpenOCD download is already running"), {
                code: "PROBE_BUSY",
                retryable: true
            })
        );
    }
    if (sharedChild) sharedChild = null;
    // Configurations may only be safe relative paths inside the OpenOCD scripts directory
    if (!isSafeCfg(options.probe) || !isSafeCfg(options.target)) {
        return Promise.reject(new Error(`非法的 OpenOCD 配置名：${options.probe} / ${options.target}`));
    }
    const elfPath = options.elf.replace(/\\/g, "/");
    const displayElfPath = (options.originalElf || elfPath).replace(/\\/g, "/").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
    // ELF paths containing spaces must be quoted, or OpenOCD's Tcl parser splits them into several arguments
    let launch;
    let programCmd;
    try {
        launch = resolveOpenOcdLaunch(options.executable, options.probe, options.target, options.transport);
        const ranges = requiresFlashBounds(options.target) ? imageRanges({ file: elfPath }) : undefined;
        programCmd = buildFlashProgramCommand(quoteTclWord(elfPath), flashSpeedKhz(options), ranges, {
            explicitSpeed: Number(options.adapterSpeedKhz) > 0,
            allowHighRtt: options.allowHighRtt === true
        });
    } catch (error) {
        return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
        const { terminal, writeEmitter, created } = acquireTerminal(vscode);
        terminal.show(true);
        const preserveWorkArea = "foreach _ep_target [target names] { $_ep_target configure -work-area-backup 1 }";
        const args = [
            ...buildOpenOcdConfigArgs(launch, options.transport, options),
            "-c",
            "bindto 127.0.0.1",
            "-c",
            "tcl_port disabled",
            "-c",
            "gdb_port disabled",
            "-c",
            "telnet_port disabled",
            ...withTargetCheck([preserveWorkArea, programCmd], options.targetCheck, options.target).flatMap(
                (command) => ["-c", command]
            )
        ];
        const targetCheck = targetCheckMonitor(options.targetCheck);
        // The terminal shows parsed key events and the final verdict, not raw OpenOCD output
        const print = (text, color) => writeEmitter.fire((color || "") + text + "\x1b[0m\r\n");
        const printEvent = (event) => {
            const color = event.level === "error" ? "\x1b[31m" : event.level === "success" ? "\x1b[32m" : "";
            const icon = event.level === "error" ? "✗" : event.level === "success" ? "✓" : "→";
            print(`${icon} ${event.message}`, color);
        };
        print("\x1b[1;36mEmberProbe 固件下载\x1b[0m");
        print(`固件 ${displayElfPath}`);
        print(`探针 ${options.probeDisplay || options.probe} · 目标 ${options.target}\r\n`);
        onProgress({ stage: "start", level: "info", key: "run.starting", message: "正在启动 OpenOCD" });
        let child;
        try {
            child = spawn(launch.executable, args, {
                cwd: launch.cwd,
                env: openOcdEnvironment(launch.executable),
                windowsHide: true,
                shell: false
            });
            sharedChild = child;
        } catch (error) {
            print(`✗ 启动 OpenOCD 失败：${error.message}`, "\x1b[31m");
            // Remove a newly created terminal whose launch failed; a reused terminal keeps its history
            if (created) terminal.dispose();
            reject(error);
            return;
        }
        const pending = {
            stdout: createLineDecoder((line) => flushLine(line)),
            stderr: createLineDecoder((line) => flushLine(line))
        };
        let lastError = "";
        let spawnFailed = false;
        let timedOut = false;
        let terminalError = null;
        let phase = "openocd_start";
        const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : flashTimeoutMs(options, 120000);
        const timeout = setTimeout(() => {
            timedOut = true;
            const timeoutError = Object.assign(new Error(`OpenOCD 下载超时（${timeoutMs}ms）`), {
                code: "OPENOCD_TIMEOUT",
                stage: phase,
                retryable: false,
                details: {
                    ...connectionDetails(options),
                    timeoutMs,
                    resultUnknown: true,
                    openocdTail: rawTail.slice(-20).map((line) => line.slice(0, 500))
                }
            });
            terminalError = timeoutError;
            try {
                child.kill();
            } catch (error) {
                /* process may already be exiting */
            }
            setTimeout(() => {
                if (child.exitCode == null && child.signalCode == null) {
                    try {
                        child.kill("SIGKILL");
                    } catch (error) {
                        /* process may already be exiting */
                    }
                }
            }, 500).unref?.();
            print(`\r\n\x1b[1;31m✗ ${timeoutError.message}\x1b[0m`);
            onProgress({ stage: "error", level: "error", message: timeoutError.message });
        }, timeoutMs);
        const errors = [];
        const stats = {
            wrote: null,
            verified: null,
            probe: "",
            chip: "",
            deviceId: "",
            flashSize: "",
            clock: "",
            flashClock: "",
            fallback: false
        };
        const rawTail = [];
        const trackFlashClock = flashClockTracker();
        let pendingTcpHeaderError = null;
        // OpenOCD logs everything to stderr, parsed line by line; unrecognized lines are not shown and only kept for
        // failure diagnosis
        const processLine = (text) => {
            targetCheck.line(text);
            if (text) {
                phase = flashPhaseFromLine(text, phase);
                rawTail.push(text);
                // Bounded by the process output limit; classify before trimming for display.
            }
            const event = parseLine(text);
            const flashKhz = trackFlashClock(text);
            if (flashKhz && event) {
                event.flashClock = `${flashKhz} kHz`;
                event.params = { clock: event.flashClock };
                event.message = `烧录时钟 ${event.flashClock}`;
            }
            if (!event) return;
            // Tcl handles these failures itself; a real failure still exits non-zero with the raw tail.
            if (event.level === "error" && isTentativeFlashPhase(phase)) return;
            printEvent(event);
            if (event.level === "error") {
                lastError = event.message;
                if (!errors.includes(event.message)) errors.push(event.message);
            }
            if (event.stage === "probe" && !stats.probe) stats.probe = event.message;
            if (event.stage === "chip") {
                if (event.chip) stats.chip = event.chip;
                if (event.deviceId && !stats.deviceId) stats.deviceId = event.deviceId;
            }
            if (event.stage === "flash" && event.flashSize && !stats.flashSize) stats.flashSize = event.flashSize;
            if (event.stage === "adapter" && event.clock && !stats.clock) stats.clock = event.clock;
            if (event.flashClock) stats.flashClock = event.flashClock;
            if (event.key === "run.speedFallback") stats.fallback = true;
            if (event.stage === "program" && event.bytes) stats.wrote = event;
            if (event.stage === "verify" && event.bytes) stats.verified = event;
            onProgress(event);
        };
        const flushLine = (line) => {
            const text = line.replace(/\r/g, "");
            if (pendingTcpHeaderError !== null) {
                const held = pendingTcpHeaderError;
                pendingTcpHeaderError = null;
                if (isBenignTcpPeekWouldBlock(text)) return;
                processLine(held);
            }
            if (isCmsisDapTcpHeaderError(text)) {
                pendingTcpHeaderError = text;
                return;
            }
            if (isBenignTcpPeekWouldBlock(text)) return;
            processLine(text);
        };
        let outputBytes = 0;
        const consume = (stream, chunk) => {
            if (timedOut || spawnFailed) return;
            outputBytes += chunk.length;
            if (outputBytes > 4 * 1024 * 1024 || pending[stream].length + chunk.length > 65536) {
                timedOut = true;
                clearTimeout(timeout);
                terminalError = Object.assign(new Error("OpenOCD output limit exceeded"), {
                    code: "OPENOCD_OUTPUT_LIMIT",
                    stage: phase,
                    retryable: false,
                    details: {
                        ...connectionDetails(options),
                        resultUnknown: true,
                        openocdTail: rawTail.slice(-20).map((line) => line.slice(0, 500))
                    }
                });
                try {
                    child.kill("SIGKILL");
                } catch {
                    /* Retain ownership until close. */
                }
                return;
            }
            pending[stream].write(chunk);
        };
        child.stdout.on("data", (chunk) => consume("stdout", chunk));
        child.stderr.on("data", (chunk) => consume("stderr", chunk));
        child.on("error", (error) => {
            clearTimeout(timeout);
            if (timedOut) return;
            spawnFailed = true;
            const isEnoent = error.code === "ENOENT";
            const message = isEnoent ? `找不到 OpenOCD：${options.executable}` : error.message;
            print("\r\n\x1b[1;31m✗ 下载失败\x1b[0m");
            print(`  失败原因：${message}`, "\x1b[31m");
            onProgress({
                stage: "error",
                level: "error",
                key: isEnoent ? "run.notFound" : undefined,
                params: { path: options.executable },
                message
            });
            reject(error);
        });
        child.on("close", (code) => {
            clearTimeout(timeout);
            if (sharedChild === child) sharedChild = null;
            for (const stream of ["stdout", "stderr"]) pending[stream].end();
            if (pendingTcpHeaderError !== null) {
                const held = pendingTcpHeaderError;
                pendingTcpHeaderError = null;
                processLine(held);
            }
            if (spawnFailed) return; // spawn failures are handled by the error event
            if (terminalError) {
                reject(terminalError);
                return;
            }
            const mismatch = targetCheck.error();
            if (mismatch) {
                print("\r\n\x1b[1;31m✗ 目标芯片与自动模式记录的不同，未执行下载\x1b[0m");
                print(`  记录 ${mismatch.i18nParams.expected}`);
                print(`  当前 ${mismatch.i18nParams.actual}`, "\x1b[31m");
                onProgress({
                    stage: "error",
                    level: "error",
                    key: mismatch.i18nKey,
                    params: mismatch.i18nParams,
                    message: mismatch.message
                });
                reject(mismatch);
                return;
            }
            if (code === 0) {
                const elfName = displayElfPath.split("/").pop() || displayElfPath;
                print("\r\n\x1b[1;32m✓ 固件下载并校验成功\x1b[0m");
                print(`  固件 ${elfName}`);
                const chipLine = [stats.chip, stats.deviceId].filter(Boolean).join(" · ");
                if (chipLine) print(`  芯片 ${chipLine}`);
                if (stats.flashSize) print(`  Flash 容量 ${stats.flashSize}`);
                if (stats.probe) print(`  探针 ${stats.probe}`);
                if (stats.clock) print(`  时钟 ${stats.clock}`);
                if (stats.flashClock)
                    print(`  烧录时钟 ${stats.fallback ? `${stats.flashClock} 未通过，已降速重烧` : stats.flashClock}`);
                if (stats.wrote)
                    print(
                        `  写入 ${stats.wrote.bytes} bytes，耗时 ${stats.wrote.seconds}s${stats.wrote.speed ? `（${stats.wrote.speed}）` : ""}`
                    );
                if (stats.verified)
                    print(
                        `  校验 ${stats.verified.bytes} bytes，耗时 ${stats.verified.seconds}s${stats.verified.speed ? `（${stats.verified.speed}）` : ""}`
                    );
                print(`  目标 ${options.target} · 探针配置 ${options.probeDisplay || options.probe}`);
                onProgress({ stage: "done", level: "success", key: "run.downloadSuccess", message: "下载成功" });
                resolve({
                    code,
                    unchanged: false,
                    flashClock: stats.flashClock,
                    speedFallback: stats.fallback
                });
            } else {
                const failureText = code === null ? "下载已取消（终端被关闭）" : `下载失败（退出代码 ${code}）`;
                print(`\r\n\x1b[1;31m✗ ${failureText}\x1b[0m`);
                const diagnosticLines = effectiveFlashDiagnosticLines(rawTail);
                if (errors.length) {
                    print("  失败原因：");
                    for (const message of errors.slice(-5)) print(`  • ${message}`, "\x1b[31m");
                    const hint = hintForErrors(diagnosticLines, { probe: options.probe });
                    if (hint) print(`  建议：${hint}`, "\x1b[33m");
                } else if (rawTail.length) {
                    print("  未解析到明确错误，OpenOCD 末尾输出：");
                    for (const raw of rawTail.slice(-5)) print(`  ${raw}`, "\x1b[2m");
                }
                const diagnostic = diagnoseOpenOcdFailure(diagnosticLines, {
                    ...connectionDetails(options),
                    exitCode: code
                });
                reject(Object.assign(new Error(lastError || failureText), diagnostic));
            }
        });
    });
}
module.exports = {
    runOpenOcd,
    acquireTerminal,
    parseLine,
    isSafeCfg,
    quoteTclWord,
    hintForErrors,
    diagnoseOpenOcdFailure
};
