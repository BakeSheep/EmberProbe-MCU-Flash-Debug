"use strict";

// Backend-agnostic streaming defmt decoder backed by `emberprobe-probe-rs --defmt-decode <elf>`.
// Raw RTT channel bytes from any backend (OpenOCD, probe-rs, XR-DAP) are fed over NDJSON stdin/stdout so the
// original wire stream remains untouched in RttBuffer while decoded UTF-8 log lines populate a companion buffer.
const { spawn } = require("child_process");
const { StringDecoder } = require("string_decoder");
const { SYSTEM_CLOCK } = require("./samplingClock");
const { colorizeDefmtLine } = require("./rttLineFormatter");

const START_TIMEOUT_MS = 5000;
const STOP_TIMEOUT_MS = 1000;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_PENDING_CHUNKS = 256;
const MAX_PENDING_BYTES = 1024 * 1024;

const LEVEL_TAGS = Object.freeze({
    trace: "TRACE",
    debug: "DEBUG",
    info: "INFO",
    warn: "WARN",
    error: "ERROR"
});

function defmtError(code, message, details) {
    return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

// Formats a single decoded defmt frame into plain UTF-8 text ending with LF.
function formatDefmtFrame(frame) {
    if (!frame || typeof frame !== "object") return "";
    const parts = [];
    if (typeof frame.timestamp === "string" && frame.timestamp.length) parts.push(frame.timestamp);
    const level = LEVEL_TAGS[String(frame.level || "").toLowerCase()];
    if (level) parts.push(`[${level}]`);
    const message = String(frame.message ?? "");
    parts.push(message);
    if (typeof frame.file === "string" && frame.file.length) {
        const suffix = Number.isInteger(frame.line) && frame.line > 0 ? `${frame.file}:${frame.line}` : frame.file;
        parts.push(`(${suffix})`);
    }
    return `${parts.join(" ")}\n`;
}

function classifyStartFailure(rawError, stderr, exitCode) {
    if (rawError?.code && String(rawError.code).startsWith("RTT_DEFMT_")) {
        return defmtError(rawError.code, String(rawError.message || "defmt decoder failed"));
    }
    const tail = String(stderr || "").trim();
    if (
        rawError?.code === "PROBE_RS_CONNECTION_FAILED" ||
        /First request must initialize/i.test(String(rawError?.message || tail))
    ) {
        return defmtError(
            "RTT_DEFMT_HELPER_OLD",
            "Update the emberprobe-probe-rs helper to decode defmt RTT streams",
            tail ? { helperTail: tail.slice(-500) } : undefined
        );
    }
    return defmtError(
        "RTT_DEFMT_INIT_FAILED",
        String(rawError?.message || tail || `defmt decoder exited (${exitCode ?? "unknown"})`),
        tail ? { helperTail: tail.slice(-500) } : undefined
    );
}

class RttDefmtDecoder {
    constructor({
        executable,
        elfPath,
        elfSha256 = "",
        spawn: spawnFn = spawn,
        clock = SYSTEM_CLOCK,
        onText = (_text) => {},
        onError = (_error) => {},
        onGap = null
    }) {
        this._executable = executable;
        this._elfPath = elfPath;
        this._elfSha256 = elfSha256;
        this._spawn = spawnFn;
        this.clock = { ...SYSTEM_CLOCK, ...clock };
        this._onText = onText;
        this._onError = onError;
        this._onGap = typeof onGap === "function" ? onGap : null;
        this._child = null;
        this._ready = false;
        this._stopped = false;
        this._exited = false;
        this._exitPromise = null;
        this._resolveExit = null;
        this._stdoutDecoder = new StringDecoder("utf8");
        this._stdoutBuffer = "";
        this._stdoutBytes = 0;
        this._stderr = "";
        this._startPending = null;
        this._queue = []; // pending { kind, bytes } awaiting responses in FIFO order
        this._pendingBytes = 0;
        this._inFlight = 0;
        this._stats = {
            encoding: null,
            hasTimestamp: false,
            locations: false,
            framesDecoded: 0,
            malformedFrames: 0,
            droppedInputBytes: 0,
            elfSha256: this._elfSha256 || null
        };
    }

    stats() {
        return { ...this._stats };
    }

    start(timeoutMs = START_TIMEOUT_MS) {
        if (this._child) return Promise.reject(defmtError("RTT_DEFMT_INIT_FAILED", "defmt decoder already started"));
        if (!this._elfPath)
            return Promise.reject(defmtError("RTT_DEFMT_ELF_REQUIRED", "Select an ELF to decode defmt"));
        this._exitPromise = new Promise((resolve) => {
            this._resolveExit = resolve;
        });
        const child = this._spawn(this._executable, ["--defmt-decode", this._elfPath], {
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"]
        });
        this._child = child;
        return new Promise((resolve, reject) => {
            const timer = this.clock.schedule(() => {
                const error = defmtError(
                    "RTT_DEFMT_HELPER_OLD",
                    "Timed out waiting for the defmt decoder to initialize; update emberprobe-probe-rs if needed"
                );
                this._failStart(error);
                void this.stop();
            }, timeoutMs);
            this._startPending = { resolve, reject, timer };
            child.once("error", (/** @type {NodeJS.ErrnoException} */ error) => {
                this._exited = true;
                this._resolveExit?.(true);
                const mapped =
                    error?.code === "ENOENT"
                        ? defmtError("RTT_DEFMT_HELPER_UNAVAILABLE", "The emberprobe-probe-rs helper is unavailable")
                        : defmtError("RTT_DEFMT_INIT_FAILED", error?.message || "Failed to start defmt decoder");
                this._handleFailure(mapped);
            });
            child.once("close", (code) => {
                this._exited = true;
                this._resolveExit?.(true);
                if (!this._stopped) {
                    this._handleFailure(classifyStartFailure(null, this._stderr, code));
                }
            });
            child.stdin?.on("error", () => {
                /* Process close/error reports the failure. */
            });
            child.stderr?.on("data", (chunk) => {
                this._stderr = (this._stderr + String(chunk)).slice(-4000);
            });
            child.stdout?.on("data", (chunk) => this._onStdout(chunk));
        });
    }

    feed(chunk) {
        if (this._stopped || !this._ready || !this._child || this._exited) return;
        const bytes = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk ?? ""));
        if (!bytes.length) return;
        // Reserve one slot for a reset after a gap, even when the helper stops draining.
        if (this._queue.length >= MAX_PENDING_CHUNKS - 1 || this._pendingBytes + bytes.length > MAX_PENDING_BYTES) {
            this._stats.droppedInputBytes += bytes.length;
            this._onGap?.(bytes.length);
            this.reset();
            return;
        }
        this._queue.push({ kind: "feed", bytes });
        this._pendingBytes += bytes.length;
        this._pump();
    }

    reset() {
        if (this._stopped || !this._ready || !this._child || this._exited) return;
        if (this._queue.at(-1)?.kind === "reset") return;
        this._queue.push({ kind: "reset", bytes: null });
        this._pump();
    }

    async stop(timeoutMs = STOP_TIMEOUT_MS) {
        if (this._stopped) return true;
        this._stopped = true;
        this._ready = false;
        this._queue = [];
        this._pendingBytes = 0;
        this._failStart(defmtError("RTT_CANCELLED", "defmt decoder stopped"));
        const child = this._child;
        if (!child || this._exited) return true;
        try {
            child.stdin?.write('{"op":"close"}\n');
            child.stdin?.end();
        } catch {
            /* Fall through to timed kill. */
        }
        const exited = await this._waitForExit(timeoutMs);
        if (!exited && !this._exited) {
            try {
                child.kill();
            } catch {
                /* Process already gone. */
            }
            await this._waitForExit(timeoutMs);
        }
        return true;
    }

    _waitForExit(timeoutMs) {
        if (!this._child || this._exited) return Promise.resolve(true);
        return new Promise((resolve) => {
            const timer = this.clock.schedule(() => resolve(false), timeoutMs);
            this._exitPromise.then(() => {
                this.clock.cancel(timer);
                resolve(true);
            });
        });
    }

    _pump() {
        if (this._inFlight > 0 || !this._queue.length || this._stopped || !this._child || this._exited) return;
        const next = this._queue.shift();
        if (next.bytes) this._pendingBytes = Math.max(0, this._pendingBytes - next.bytes.length);
        const line =
            next.kind === "reset" ? '{"op":"reset"}\n' : `{"op":"feed","hex":"${next.bytes.toString("hex")}"}\n`;
        this._inFlight++;
        try {
            this._child.stdin.write(line);
        } catch (error) {
            this._inFlight = Math.max(0, this._inFlight - 1);
            this._handleFailure(
                defmtError("RTT_DEFMT_INIT_FAILED", error?.message || "Failed to write to defmt decoder")
            );
        }
    }

    _onStdout(chunk) {
        if (this._stopped) return;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ""));
        // The helper budget applies to each wire line, regardless of UTF-8 width or pipe chunking.
        let start = 0;
        while (start < bytes.length && !this._stopped) {
            const newline = bytes.indexOf(10, start);
            const end = newline < 0 ? bytes.length : newline;
            this._stdoutBytes += end - start;
            if (this._stdoutBytes > MAX_LINE_BYTES) {
                this._handleFailure(
                    defmtError("RTT_DEFMT_INIT_FAILED", "defmt decoder output exceeded its line budget")
                );
                void this.stop();
                return;
            }
            this._stdoutBuffer += this._stdoutDecoder.write(bytes.subarray(start, end));
            if (newline < 0) return;
            const line = (this._stdoutBuffer + this._stdoutDecoder.end()).trim();
            this._stdoutBuffer = "";
            this._stdoutBytes = 0;
            if (line) this._handleLine(line);
            start = newline + 1;
        }
    }

    _handleLine(line) {
        let message;
        try {
            message = JSON.parse(line);
            if (!message || typeof message !== "object" || Array.isArray(message))
                throw new Error("Invalid defmt response");
        } catch {
            this._handleFailure(classifyStartFailure(null, this._stderr || line, null));
            void this.stop();
            return;
        }
        if (message.event === "ready") {
            this._ready = true;
            this._stats.encoding = typeof message.encoding === "string" ? message.encoding : "rzcobs";
            this._stats.hasTimestamp = message.hasTimestamp === true;
            this._stats.locations = message.locations === true;
            if (this._startPending) {
                const { resolve, timer } = this._startPending;
                this._startPending = null;
                this.clock.cancel(timer);
                resolve(this.stats());
            }
            this._pump();
            return;
        }
        if (message.event === "error") {
            this._handleFailure(classifyStartFailure(message, this._stderr, null));
            void this.stop();
            return;
        }
        this._inFlight = Math.max(0, this._inFlight - 1);
        if (message.ok === false) {
            this._handleFailure(classifyStartFailure(message.error || message, this._stderr, null));
            void this.stop();
            return;
        }
        const malformed = Number.isInteger(message.malformed) && message.malformed > 0 ? message.malformed : 0;
        if (malformed) this._stats.malformedFrames += malformed;
        const frames = Array.isArray(message.frames) ? message.frames : [];
        let text = "";
        for (const frame of frames) {
            text += formatDefmtFrame(frame);
            this._stats.framesDecoded++;
        }
        if (malformed) text += `[defmt] skipped ${malformed} malformed frame${malformed === 1 ? "" : "s"}\n`;
        if (text) this._onText(text);
        this._pump();
    }

    _failStart(error) {
        if (!this._startPending) return false;
        const { reject, timer } = this._startPending;
        this._startPending = null;
        this.clock.cancel(timer);
        reject(error);
        return true;
    }

    _handleFailure(error) {
        if (this._failStart(error)) return;
        if (!this._stopped) this._onError(error);
    }
}

module.exports = {
    MAX_PENDING_BYTES,
    MAX_PENDING_CHUNKS,
    RttDefmtDecoder,
    colorizeDefmtLine,
    formatDefmtFrame
};
