"use strict";
// The OpenOCD server behind a managed session: its command line, spawn, line-by-line log delivery, the log tail that
// diagnostics are built from, its exit, and stopping it (kill when the shutdown request could not be sent, then kill
// again and SIGKILL while it outlives each wait). What a log line means for the session stays with the session.
const net = require("net");
const { spawn } = require("child_process");
const { createLineDecoder } = require("./toolOutput");
const { normalizeAdapterSpeed } = require("./hardware/probeConnection");
const {
    buildOpenOcdConfigArgs,
    buildOpenOcdRtosArgs,
    buildOpenOcdTargetArgs,
    openOcdEnvironment,
    resolveOpenOcdLaunch
} = require("./openocdScripts");
const { withTargetCheck } = require("./chip/targetIdentity");
const { SYSTEM_CLOCK } = require("./samplingClock");
const {
    isProbeCommunicationFailure,
    createTcpPeekDrainFilter,
    connectionDetails
} = require("./hardware/openocdDiagnostics");

function isTransportProbeFailure(line) {
    return isProbeCommunicationFailure(line) || /WriteFile|ReadFile|LIBUSB_ERROR_NO_DEVICE/i.test(String(line || ""));
}

// During a tentative debug download clock boost, a probe mismatch or target comm error can recover via slow fallback;
// hard USB/HID transport errors still abort immediately.
function isTentativeBoostRecoverableLog(line) {
    return /cmsis[-_]dap (?:command|transfer count) mismatch\b|target communication error/i.test(String(line || ""));
}

// A failed probe transport ends sampling even when the device is still enumerated.
function isFatalProbeLog(line) {
    return isTransportProbeFailure(line) || /target communication error/i.test(String(line || ""));
}

// Resolves true on the first "exit" or "close": once the process has exited its USB handle is
// released, while "close" also waits for stdio, which Windows can hold open past the stop budget.
function waitForChildExit(child, timeoutMs, clock = SYSTEM_CLOCK) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (exited) => {
            if (settled) return;
            settled = true;
            clock.cancel(timer);
            child.removeListener("exit", onExit);
            child.removeListener("close", onExit);
            resolve(exited);
        };
        const onExit = () => finish(true);
        const timer = clock.schedule(() => finish(false), timeoutMs);
        child.once("exit", onExit);
        child.once("close", onExit);
        if (child.exitCode !== null || child.signalCode != null) finish(true);
    });
}

const DCACHE_PROBE_CMD =
    'set _ep_ci ""; catch { set _ep_ci [capture {cortex_m cache_info}] }; ' +
    "if {[regexp -nocase {L[0-9]+ [DU]-Cache:} $_ep_ci]} { " +
    'set _ep_ccr [read_memory 0xE000ED14 32 1]; format "EP_DCACHE:%s:%s" $_ep_ccr $_ep_ci ' +
    '} else { format "EP_DCACHE:NONE" }';

function parseDcacheProbe(reply) {
    const match = String(reply || "").match(/^EP_DCACHE:([^:]+):([\s\S]*)$/);
    if (!match) return { enabled: false, sizeKb: null };
    const ccr = Number(match[1].trim());
    if (!Number.isFinite(ccr) || ((ccr >>> 0) & 0x10000) === 0) return { enabled: false, sizeKb: null };
    const sizeMatch = match[2].match(/L\d+\s+[DU]-Cache:[^\n]*?cache size\s+(\d+)\s*KBytes/i);
    return { enabled: true, sizeKb: sizeMatch ? Number(sizeMatch[1]) : null };
}

async function detectDcache(tcl, options = {}) {
    if (options.dcacheProbe === false) return { enabled: false, sizeKb: null };
    try {
        return parseDcacheProbe(await tcl.probe(DCACHE_PROBE_CMD, 500));
    } catch {
        return { enabled: false, sizeKb: null };
    }
}

// Lets the OS pick a free ephemeral port. OpenOCD's Tcl port has no authentication, so a fixed port would let any local
// process connect during sampling and issue halt/write_memory; pick a random one unless a port is configured.
function findFreePort() {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.unref();
        server.once("error", () => resolve(0));
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = address && typeof address === "object" ? address.port : 0;
            server.close(() => resolve(port));
        });
    });
}

// The executable, working directory and arguments of a managed server: Tcl on loopback `port`, GDB on `gdbPort` in
// debug mode only, and init without halt or reset.
function managedServerLaunch(options, mode, port, gdbPort) {
    const launch = resolveOpenOcdLaunch(options.executable, options.probe, options.target, options.transport);
    const args = [
        ...buildOpenOcdConfigArgs(launch, options.transport, {
            ...options,
            adapterSpeedKhz:
                mode === "standalone"
                    ? normalizeAdapterSpeed(options.samplingAdapterSpeedKhz) || options.adapterSpeedKhz
                    : options.adapterSpeedKhz
        }),
        "-c",
        "bindto 127.0.0.1",
        "-c",
        `tcl_port ${port}`,
        "-c",
        mode === "debug" ? `gdb_port ${gdbPort}` : "gdb_port disabled",
        "-c",
        "telnet_port disabled",
        ...(mode === "debug" ? buildOpenOcdTargetArgs(options, options.gdbPorts) : []),
        // RTOS awareness is configured only in debug mode: standalone sampling is non-intrusive polling, and
        // letting OpenOCD walk kernel data structures would change it.
        ...(mode === "debug" ? buildOpenOcdRtosArgs(options.rtos, !!options.serverGroup) : []),
        ...(mode === "debug"
            ? ["-c", "foreach _ep_target [target names] { $_ep_target configure -work-area-backup 1 }"]
            : []),
        // Initialize only, without halt or reset, to stay non-intrusive; automatic mode checks the target chip
        // afterwards
        ...withTargetCheck(["init"], options.targetCheck, options.target).flatMap((command) => ["-c", command]),
        ...(mode === "standalone" ? ["-c", "if {[llength [info commands poll_interval]]} { poll_interval 500 }"] : [])
    ];
    return { executable: launch.executable, cwd: launch.cwd, probePath: launch.probePath, args };
}

function notFoundError(error, executable) {
    const spawnError = /** @type {NodeJS.ErrnoException} */ (error);
    return spawnError.code === "ENOENT"
        ? Object.assign(new Error(`OpenOCD not found：${executable}`), {
              i18nKey: "run.notFound",
              i18nParams: { path: executable }
          })
        : new Error(spawnError.message);
}

function kill(child, signal) {
    try {
        child.kill(signal);
    } catch (e) {
        /* ignore */
    }
}

class OpenOcdProcess {
    constructor(clock = SYSTEM_CLOCK) {
        this.clock = clock;
        this.child = null;
        // Recent log lines for diagnostics.
        this.logTail = [];
        this._rawTail = "";
        this._readyPattern = null;
        this.listening = false;
        this.hadTcpPeekWouldBlock = false;
    }

    // Spawns OpenOCD; throws when it cannot. `onLine` receives each non-empty trimmed log line, `onError` a process
    // error after spawn, and `onClose(code)` the exit once its output is drained. `executable` is the configured path,
    // for the not-found message.
    start(launch, { port, executable, tcpPeekDrain = false, onLine, onError, onClose }) {
        this._readyPattern = new RegExp(`Listening on port\\s+${port}\\s+for tcl connections`, "i");
        this.hadTcpPeekWouldBlock = false;
        try {
            this.child = spawn(launch.executable, launch.args, {
                cwd: launch.cwd,
                env: openOcdEnvironment(launch.executable),
                windowsHide: true,
                shell: false
            });
        } catch (error) {
            throw notFoundError(error, executable);
        }
        const child = this.child;
        child.on("error", (error) => onError(notFoundError(error, executable)));
        const tcpDrainFilter = createTcpPeekDrainFilter({
            enabled: tcpPeekDrain === true,
            onLine: (clean) => {
                if (clean) onLine(clean);
            }
        });
        const deliver = (line) => {
            const clean = line.trim();
            if (!clean) return;
            tcpDrainFilter.feed(clean);
            if (tcpDrainFilter.hadTcpPeekWouldBlock) this.hadTcpPeekWouldBlock = true;
        };
        const decoders = { stdout: createLineDecoder(deliver), stderr: createLineDecoder(deliver) };
        child.stdout.on("data", (chunk) => decoders.stdout.write(chunk));
        child.stderr.on("data", (chunk) => decoders.stderr.write(chunk));
        child.on("close", (code) => {
            for (const stream of ["stdout", "stderr"]) decoders[stream].end();
            tcpDrainFilter.flush();
            if (tcpDrainFilter.hadTcpPeekWouldBlock) this.hadTcpPeekWouldBlock = true;
            if (this.child === child) this.child = null;
            onClose(code);
        });
    }

    // Keeps `line` for diagnostics and notices when Tcl starts listening.
    record(line) {
        this._rawTail = (this._rawTail + line + "\n").slice(-2000);
        if (!this.listening && this._readyPattern?.test(this._rawTail)) this.listening = true;
        this.logTail.push(line.slice(0, 500));
        if (this.logTail.length > 4096) this.logTail.shift();
    }

    diagnosticDetails(options, extra = {}) {
        return {
            ...connectionDetails(options),
            ...(options?.backendKind ? { backendKind: options.backendKind } : {}),
            ...(this.hadTcpPeekWouldBlock ? { hadTcpPeekWouldBlock: true } : {}),
            ...extra
        };
    }

    // "exit" already proves the process released the probe; "close" can lag while stdio drains.
    waitForExit(timeoutMs = 1200) {
        const child = this.child;
        if (!child || child.exitCode !== null || child.signalCode != null) return Promise.resolve(true);
        return waitForChildExit(child, Math.max(100, Number(timeoutMs) || 1200), this.clock);
    }

    kill() {
        if (this.child && !this.child.killed) kill(this.child);
    }

    // Ends `child` after a shutdown request that was `sent` or not; `exited` is the wait that started with the request.
    // Resolves whether it exited.
    async terminate(child, sent, exited) {
        const running = () => !!child && child.exitCode == null && child.signalCode == null;
        if (!sent && running()) kill(child);
        let closed = await exited;
        if (!closed && running()) {
            kill(child);
            closed = await waitForChildExit(child, 400, this.clock);
        }
        if (!closed && running()) {
            const forcedExit = this.waitForExit(400);
            kill(child, "SIGKILL");
            closed = await forcedExit;
        }
        if (this.child === child && (closed || child?.exitCode !== null)) this.child = null;
        return closed;
    }
}

module.exports = {
    OpenOcdProcess,
    managedServerLaunch,
    findFreePort,
    DCACHE_PROBE_CMD,
    parseDcacheProbe,
    detectDcache,
    isFatalProbeLog,
    isTransportProbeFailure,
    isTentativeBoostRecoverableLog,
    waitForChildExit
};
