"use strict";
const { buildOpenOcdConfigArgs, openOcdEnvironment, resolveOpenOcdLaunch } = require("../openocdScripts");

const {
    diagnoseOpenOcdFailure,
    connectionDetails,
    isCmsisDapTcpHeaderError,
    isBenignTcpPeekWouldBlock
} = require("../hardware/openocdDiagnostics");
const { effectiveFlashDiagnosticLines } = require("../hardware/openocdFlash");
const { spawn } = require("child_process");
const { createLineDecoder } = require("../toolOutput");
const { withTargetCheck, targetCheckMonitor } = require("../chip/targetIdentity");

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function openOcdNotFound(executable) {
    return Object.assign(new Error(`找不到 OpenOCD：${executable}`), {
        i18nKey: "run.notFound",
        i18nParams: { path: executable }
    });
}

function normalizeSpawnError(error, executable) {
    return error && error.code === "ENOENT"
        ? openOcdNotFound(executable)
        : new Error(error && error.message ? error.message : String(error));
}

// Runs a one-shot OpenOCD task: builds -f/-c arguments, splits stdout/stderr lines, strips ANSI, and handles timeouts,
// ENOENT and the log tail. Resolves { exitCode, openocdTail, commands }; callers judge non-zero exit codes together
// with their parsed results.
function runOpenOcdOnce(options) {
    const commands = withTargetCheck(options.buildCommands(), options.targetCheck, options.target);
    const targetCheck = targetCheckMonitor(options.targetCheck);
    let launch;
    try {
        launch = (options.resolveLaunch || resolveOpenOcdLaunch)(
            options.executable,
            options.probe,
            options.target,
            options.transport
        );
    } catch (error) {
        return Promise.reject(error);
    }
    const args = [
        ...buildOpenOcdConfigArgs(launch, options.transport, options),
        "-c",
        "bindto 127.0.0.1",
        "-c",
        "tcl_port disabled",
        "-c",
        "gdb_port disabled",
        "-c",
        "telnet_port disabled"
    ];
    for (const command of commands) args.push("-c", command);
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
    const tailLimit = Number(options.tailLimit) > 0 ? Number(options.tailLimit) : 20;
    const spawnImpl = options.spawnImpl || spawn;

    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawnImpl(launch.executable, args, {
                cwd: launch.cwd,
                env: openOcdEnvironment(launch.executable),
                windowsHide: true,
                shell: false
            });
        } catch (error) {
            reject(normalizeSpawnError(error, launch.executable));
            return;
        }

        const openocdTail = [];
        const diagnosticLines = [];
        let pendingTcpHeaderError = null;
        const pending = {
            stdout: createLineDecoder((line) => handleLine(line)),
            stderr: createLineDecoder((line) => handleLine(line))
        };
        let settled = false;
        let terminalError = null;
        let outputBytes = 0;

        const finish = (error, exitCode, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            // A failed target check ends OpenOCD before the operation; report it instead of the exit status.
            if (!error) error = targetCheck.error();
            const effectiveLines = effectiveFlashDiagnosticLines(diagnosticLines);
            if (error) {
                if (["OPENOCD_TIMEOUT", "OPENOCD_OUTPUT_LIMIT"].includes(error.code)) {
                    const diagnostic = diagnoseOpenOcdFailure(effectiveLines, connectionDetails(options));
                    Object.assign(error, {
                        stage: diagnostic.stage,
                        retryable: false,
                        details: { ...error.details, ...diagnostic.details, timeoutMs, resultUnknown: true }
                    });
                }
                reject(error);
            } else
                resolve({
                    exitCode,
                    signal: signal || null,
                    openocdTail: openocdTail.slice(),
                    commands: commands.slice(),
                    diagnostic: diagnoseOpenOcdFailure(effectiveLines, {
                        ...connectionDetails(options),
                        executable: launch.executable,
                        exitCode,
                        signal: signal || null
                    })
                });
        };
        const recordLine = (clean) => {
            targetCheck.line(clean);
            diagnosticLines.push(clean);
            openocdTail.push(clean.slice(0, 500));
            if (openocdTail.length > tailLimit) openocdTail.shift();
            if (typeof options.onLine === "function") options.onLine(clean);
        };
        const handleLine = (raw) => {
            const clean = String(raw).replace(ANSI_RE, "").replace(/\r/g, "").trim();
            if (!clean) return;
            if (pendingTcpHeaderError !== null) {
                const held = pendingTcpHeaderError;
                pendingTcpHeaderError = null;
                if (isBenignTcpPeekWouldBlock(clean)) return;
                recordLine(held);
            }
            if (isCmsisDapTcpHeaderError(clean)) {
                pendingTcpHeaderError = clean;
                return;
            }
            if (isBenignTcpPeekWouldBlock(clean)) return;
            recordLine(clean);
        };
        const consume = (stream, chunk) => {
            if (terminalError) return;
            outputBytes += chunk.length;
            if (outputBytes > 4 * 1024 * 1024 || pending[stream].length + chunk.length > 65536) {
                terminalError = Object.assign(new Error("OpenOCD output limit exceeded"), {
                    code: "OPENOCD_OUTPUT_LIMIT"
                });
                clearTimeout(timer);
                try {
                    child.kill("SIGKILL");
                } catch {
                    /* Retain ownership until close when requested. */
                }
                if (!options.waitForCloseOnTimeout) finish(terminalError);
                return;
            }
            pending[stream].write(chunk);
        };
        const timer = setTimeout(() => {
            const timeoutError =
                typeof options.buildTimeoutError === "function"
                    ? options.buildTimeoutError(timeoutMs)
                    : Object.assign(new Error(`OpenOCD 执行超时（${timeoutMs}ms）`), { code: "OPENOCD_TIMEOUT" });
            terminalError = timeoutError;
            try {
                child.kill();
            } catch (error) {
                // The process may already have exited; keep the timeout result.
            }
            setTimeout(() => {
                if (child.exitCode == null && child.signalCode == null) {
                    try {
                        child.kill("SIGKILL");
                    } catch (error) {
                        // The process may already have exited.
                    }
                }
            }, 500).unref?.();
            if (!options.waitForCloseOnTimeout) finish(timeoutError);
        }, timeoutMs);

        child.stdout.on("data", (chunk) => consume("stdout", chunk));
        child.stderr.on("data", (chunk) => consume("stderr", chunk));
        child.on("error", (error) => {
            if (terminalError && options.waitForCloseOnTimeout) return;
            finish(normalizeSpawnError(error, launch.executable));
        });
        child.on("close", (code, signal) => {
            for (const stream of ["stdout", "stderr"]) pending[stream].end();
            if (pendingTcpHeaderError !== null) {
                const held = pendingTcpHeaderError;
                pendingTcpHeaderError = null;
                recordLine(held);
            }
            finish(terminalError, code, signal);
        });
    });
}

module.exports = { runOpenOcdOnce, openOcdNotFound, normalizeSpawnError };
