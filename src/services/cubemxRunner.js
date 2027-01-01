"use strict";
const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");
const { failure, cubeMxCommand } = require("./cubemxEnvironment");

const { createLogMonitor } = require("./cubemxLog");

async function runCubeMx(tool, directory, iocName, options = {}) {
    if (options.signal?.aborted) throw failure("CUBEMX_CANCELLED", "Generation cancelled");
    const quote = (value) => {
        if (/[\r\n"]/.test(value)) throw failure("CUBEMX_PATH_INVALID", "Invalid CLI path");
        return `"${value}"`;
    };
    // The only alternative to generation is a fixed UM1718 script for a fresh configuration.
    const mcu = options.createMcu;
    const name = path.basename(iocName, ".ioc");
    if (
        mcu !== undefined &&
        (!/^STM32[A-Za-z0-9()_-]{4,40}$/.test(mcu) ||
            !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) ||
            iocName !== name + ".ioc")
    )
        throw failure("CUBEMX_IOC_INVALID", "Invalid CubeMX MCU or project name");
    const file = quote(path.join(directory, iocName));
    const script = path.join(directory, ".emberprobe-cubemx-script.txt");
    // Suppress modal Swing dialogs in quiet mode (-w + popupwrapper), but answer CLOSE (-1) to
    // missing-firmware and migration dialogs so CubeMX never silently downloads packs or migrates.
    const popupGuard = [
        "popupwrapper set",
        'popupwrapper record_answer "Project Manager Settings" CLOSE',
        'popupwrapper record_answer "New STM32Cube firmware version available" CLOSE'
    ];
    await fs.writeFile(
        script,
        [
            ...popupGuard,
            ...(mcu
                ? [
                      "load " + mcu,
                      "project name " + name,
                      "project toolchain CMake",
                      "config saveas " + file,
                      "exit",
                      ""
                  ]
                : ["config load " + file, "project path " + quote(directory), "project generate", "exit", ""])
        ].join("\n"),
        { flag: "wx", mode: 0o600 }
    );
    if (options.signal?.aborted) {
        await fs.unlink(script);
        throw failure("CUBEMX_CANCELLED", "Generation cancelled");
    }
    const logPath = options.logPath || path.join(directory, ".emberprobe-cubemx-output.log");
    const stage = options.stage || "generating";
    return new Promise((resolve, reject) => {
        const monitor = createLogMonitor({ logPath });
        let stopped = "";
        let completed = false;
        let escalation;
        let exitDeadline;
        let confirmExit;
        const exited = new Promise((resolveExit) => {
            confirmExit = resolveExit;
        });
        const command = cubeMxCommand(tool, "-q", script);
        const child = (options.spawn || spawn)(command.command, command.args, {
            cwd: path.dirname(tool.executable),
            shell: false,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });
        const stop = (code) => {
            if (completed) return;
            stopped = code;
            try {
                child.kill();
            } catch {
                /* Keep ownership until close. */
            }
            if (escalation) return;
            escalation = setTimeout(() => {
                try {
                    child.kill("SIGKILL");
                } catch {
                    /* Keep ownership until close. */
                }
            }, options.killGraceMs ?? 500);
            exitDeadline = setTimeout(() => {
                if (completed) return;
                options.onExitUnconfirmed?.(exited, () => {
                    try {
                        child.kill("SIGKILL");
                    } catch {
                        /* Retryable. */
                    }
                });
                reject(
                    failure("CUBEMX_EXIT_UNCONFIRMED", "CubeMX exit could not be confirmed; project remains busy", {
                        stage,
                        logPath
                    })
                );
            }, options.exitTimeoutMs ?? 2000);
        };
        const cancel = () => stop("CUBEMX_CANCELLED");
        const timer = setTimeout(() => stop("CUBEMX_TIMEOUT"), options.timeoutMs || 300000);
        options.signal?.addEventListener("abort", cancel, { once: true });
        const cleanup = async () => {
            clearTimeout(timer);
            clearTimeout(escalation);
            clearTimeout(exitDeadline);
            options.signal?.removeEventListener("abort", cancel);
            try {
                await fs.unlink(script);
            } catch {
                // The generated script may already have been removed by a failed run.
            }
        };
        child.stdout.on("data", monitor.stdout);
        child.stderr.on("data", monitor.stderr);
        child.once("error", async (error) => {
            if (completed) return;
            if (child.pid) {
                stop("CUBEMX_PROCESS_FAILED");
                return;
            }
            completed = true;
            confirmExit();
            await cleanup();
            monitor.finish();
            reject(failure("CUBEMX_START_FAILED", error.message, { stage, logPath }));
        });
        child.once("close", async (code) => {
            if (completed) return;
            completed = true;
            confirmExit();
            await cleanup();
            const { log, confirmed, failureLine, diagnostic, generatedFiles, warnings, warningSummary } =
                monitor.finish();
            const details = {
                stage,
                logPath,
                warningSummary,
                log: diagnostic,
                ...(failureLine ? { failureLine } : {})
            };
            if (stopped) reject(failure(stopped, "CubeMX stopped", details));
            else if (code !== 0 || failureLine)
                reject(failure("CUBEMX_GENERATION_FAILED", "CubeMX did not complete cleanly", { code, ...details }));
            else if (!mcu && !confirmed)
                reject(failure("CUBEMX_OUTPUT_UNCONFIRMED", "CubeMX did not report successful generation", details));
            else resolve({ log, generatedFiles, logPath, warnings, warningSummary });
        });
    });
}
module.exports = { runCubeMx };
