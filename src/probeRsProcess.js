"use strict";
const { spawn } = require("child_process");
const { SYSTEM_CLOCK } = require("./samplingClock");
const { ProbeRsDecoder, encodeRequest, protocolError } = require("./probeRsProtocol");

function nativeErrorDetails(details) {
    const result = {};
    if (typeof details?.resultUnknown === "boolean") result.resultUnknown = details.resultUnknown;
    if (["preflight", "program", "verify", "reset", "debugElf"].includes(details?.flashPhase))
        result.flashPhase = details.flashPhase;
    if (typeof details?.reset === "boolean") result.reset = details.reset;
    if (
        Number.isInteger(details?.verifiedBytes) &&
        details.verifiedBytes >= 0 &&
        details.verifiedBytes <= 64 * 1024 * 1024
    )
        result.verifiedBytes = details.verifiedBytes;
    if (
        Array.isArray(details?.imageResults) &&
        details.imageResults.length <= 32 &&
        details.imageResults.every(
            (entry, index) => entry?.index === index && ["verified", "unknown", "notStarted"].includes(entry.state)
        )
    )
        result.imageResults = details.imageResults.map(({ index, state }) => ({ index, state }));
    return result;
}

class ProbeRsProcess {
    constructor(options, handlers = {}, dependencies = {}) {
        this.options = options;
        this.handlers = handlers;
        this.clock = { ...SYSTEM_CLOCK, ...options.clock };
        this.spawn = dependencies.spawn || spawn;
        this.pending = new Map();
        this.nextId = 0;
        this.stderr = "";
        this.decoder = new ProbeRsDecoder((message) => this.receive(message));
    }
    async start(params, method = "sampling.start", timeoutMs = 30000) {
        if (this.child) throw new Error("Native sampling process already started");
        this.startMethod = method;
        this.exitPromise = new Promise((resolve) => {
            this.resolveExit = resolve;
        });
        this.child = this.spawn(this.options.nativeExecutable, this.options.nativeArgs || [], {
            cwd: this.options.cwd,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"]
        });
        this.child.once("error", (error) => this.fail(error));
        this.child.once("close", (code) => {
            this.exited = true;
            this.resolveExit(true);
            if (!this.closing && !this.stopRequested)
                this.fail(
                    Object.assign(new Error(`Native sampler exited (${code}): ${this.stderr}`), {
                        code: "PROBE_RS_EXITED"
                    })
                );
            else this.rejectPending(new Error("Native sampling process stopped"));
        });
        this.child.stdin.on("error", (error) => {
            if (!this.closing) this.fail(error);
        });
        this.child.stderr.on("data", (chunk) => {
            this.stderr = (this.stderr + String(chunk)).slice(-8000);
        });
        this.child.stdout.on("data", (chunk) => {
            try {
                this.decoder.receive(chunk);
            } catch (error) {
                this.fail(error);
            }
        });
        const ready = await this.request(method, params, timeoutMs);
        this.debugCleanupPending = ["debug.start", "debug.launch"].includes(method) && !!ready?.gdbTarget;
        return ready;
    }
    request(method, params, timeoutMs = 5000) {
        if (this.failed) return Promise.reject(this.failed);
        if (!this.child || this.exited) return Promise.reject(new Error("Native sampling process is not running"));
        if (this.pending.size >= 64) return Promise.reject(protocolError("Too many native requests in flight"));
        const id = ++this.nextId;
        let frame;
        try {
            frame = encodeRequest(id, method, params);
        } catch (error) {
            return Promise.reject(error);
        }
        return new Promise((resolve, reject) => {
            const timer = this.clock.schedule(() => {
                this.fail(
                    Object.assign(new Error(`Native ${method} timed out`), {
                        code: "PROBE_RS_TIMEOUT",
                        retryable: false,
                        details: { method, timeoutMs, resultUnknown: true }
                    })
                );
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            try {
                this.child.stdin.write(frame);
            } catch (error) {
                this.fail(error);
            }
        });
    }
    receive(message) {
        if (this.exited || this.failed || (this.closing && message.type === "samples")) return;
        if (message.type === "samples") return this.handlers.onSamples?.(message);
        const value = message.value;
        if (value.event === "failure") return this.fail(this.error(value.error));
        if (value.event === "flashProgress") return this.handlers.onFlashProgress?.(value);
        if (value.event === "samplingStats") return this.handlers.onStats?.(value.generation, value.missedDeadlines);
        if (value.event === "samplingError")
            return this.handlers.onSamplingError?.(this.error(value.error), value.generation);
        const request = this.pending.get(value.id);
        if (!request) return;
        this.pending.delete(value.id);
        this.clock.cancel(request.timer);
        if (value.ok === true) request.resolve(value.result);
        else if (value.ok === false) request.reject(this.error(value.error));
        else {
            request.reject(protocolError("Native response is missing success status"));
        }
    }
    error(error) {
        const code = String(error?.code || "PROBE_RS_REQUEST_FAILED");
        if (
            code === "PROBE_RS_CONNECTION_FAILED" &&
            ["sampling.start", "chip.readPassive"].includes(this.startMethod) &&
            error?.message === "First request must initialize the session"
        )
            return Object.assign(new Error("Update the probe-rs helper to use passive access"), {
                code: "PROBE_RS_PASSIVE_HELPER_OLD",
                i18nKey: "backend.passiveHelperOld",
                retryable: false
            });
        const preflight = error?.details?.flashPhase === "preflight";
        if (
            ["flash.plan", "debug.launch"].includes(this.startMethod) &&
            (code === "PROBE_RS_FLASH_UNSUPPORTED" ||
                (code === "PROBE_RS_CONNECTION_FAILED" &&
                    error?.message === "First request must initialize the session") ||
                (preflight &&
                    code === "PROBE_RS_REQUEST_FAILED" &&
                    /^The requested chip '[\w.+-]+' was not found in the list of known targets\.$/.test(
                        error?.message
                    )))
        )
            return Object.assign(new Error("Update the probe-rs helper to use Flash with this MCU"), {
                code: "PROBE_RS_FLASH_HELPER_OLD",
                i18nKey: "backend.flashHelperOld",
                retryable: false,
                details: { flashPhase: "preflight", resultUnknown: false }
            });
        const key =
            code === "PROBE_RS_PROBE_NOT_FOUND"
                ? "backend.nativeProbeMissing"
                : code === "PROBE_RS_PROBE_AMBIGUOUS"
                  ? "backend.nativeProbeAmbiguous"
                  : code === "PROBE_RS_PROBE_INVENTORY_INCOMPLETE"
                    ? "backend.nativeProbeInventoryIncomplete"
                    : code === "PROBE_RS_FLASH_NO_ALGORITHM"
                      ? "backend.flash"
                      : code === "PROBE_RS_FLASH_RANGE"
                        ? "backend.flashRange"
                        : code === "PROBE_RS_FLASH_ELF_UNMAPPED"
                          ? "backend.flashElfUnmapped"
                          : undefined;
        return Object.assign(new Error(String(error?.message || "Native sampling failed")), {
            code,
            ...(key ? { i18nKey: key } : {}),
            retryable: false,
            details: {
                nativeTail: this.stderr,
                ...nativeErrorDetails(error?.details)
            }
        });
    }
    rejectPending(error) {
        for (const pending of this.pending.values()) {
            this.clock.cancel(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
    }
    fail(error) {
        if (this.failed || this.closing) return;
        this.failed = error;
        this.rejectPending(error);
        if (!this.stopRequested) this.handlers.onFailure?.(error);
    }
    abort(error) {
        this.stopRequested = true;
        this.fail(error);
        if (this.child && !this.exited) {
            try {
                this.child.kill();
            } catch {
                // stop still owns exit confirmation.
            }
        }
    }
    waitForExit(timeoutMs = 1200) {
        if (!this.child || this.exited) return Promise.resolve(true);
        return new Promise((resolve) => {
            const timer = this.clock.schedule(() => resolve(false), timeoutMs);
            this.exitPromise.then(() => {
                this.clock.cancel(timer);
                resolve(true);
            });
        });
    }
    stop(timeoutMs = 1200) {
        if (this.stopping) return this.stopping;
        this.stopRequested = true;
        this.stopping = (async () => {
            if (this.child && !this.exited) {
                if (!this.failed) {
                    try {
                        const ack = await this.request("stop", null, timeoutMs);
                        if (ack === true) this.debugCleanupPending = false;
                    } catch (error) {
                        if (this.debugCleanupPending) this.cleanupCause = error;
                    }
                }
                this.closing = true;
                this.rejectPending(new Error("Native sampling process stopped"));
                this.child.stdin.end();
                if (!(await this.waitForExit(timeoutMs))) {
                    try {
                        this.child.kill();
                    } catch {
                        /* A failed kill cannot establish exit. */
                    }
                    if (!(await this.waitForExit(timeoutMs))) return false;
                }
            }
            if (this.debugCleanupPending)
                throw Object.assign(
                    new Error(
                        this.cleanupCause?.message || "The probe-rs helper exited without confirming target cleanup"
                    ),
                    {
                        code: "PROBE_RS_TARGET_CLEANUP_FAILED",
                        details: { helperExited: true, resultUnknown: true }
                    }
                );
            return true;
        })().finally(() => {
            this.stopping = null;
        });
        return this.stopping;
    }
}
module.exports = { ProbeRsProcess };
