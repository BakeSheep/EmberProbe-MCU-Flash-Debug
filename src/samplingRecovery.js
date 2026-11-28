"use strict";

const { OpenOcdProcess } = require("./openocdProcess");
const { uidBaseForTarget } = require("./chip/rules");
const { serializeError } = require("./services/errorEnvelope");
const { SamplingSpeedTuner } = require("./samplingSpeed");
const { probeFamily } = require("../skills/_emberprobe/probe-connection");
const { isTcpBackend } = require("../skills/_emberprobe/probe-speed-policy");

const RECOVERY_WINDOW_MS = 30000;
const MAX_RECOVERIES_PER_WINDOW = 3;
const BULK_SERIAL = /\bUsing CMSIS-DAPv2 interface with VID:PID=[^,]+,\s*serial=([\w][\w .:-]{0,127})$/i;

// Recovery is limited to periodic, read-only USB sampling. Use the serial OpenOCD actually opened and
// a target UID observed in that same connection to keep the retained watch and probe lease bound to it.
class SamplingRecovery {
    constructor(session) {
        this.session = session;
        const { mode, options } = session;
        this.enabled =
            mode === "standalone" &&
            options.adaptiveAdapterSpeed === "sampling" &&
            probeFamily(options) === "cmsis-dap" &&
            !!uidBaseForTarget(options.target) &&
            !isTcpBackend(options);
        this.serial = "";
        this.identity = null;
        this.pending = null;
        this.retiring = null;
        this.cancelWait = null;
        this.attempts = [];
        this.completed = 0;
    }

    launchOptions() {
        const { options } = this.session;
        if (this.pending)
            return {
                ...options,
                adapterSerial: this.pending.serial,
                targetCheck: { ...options.targetCheck, target: options.target, expected: this.identity }
            };
        return this.enabled && !options.targetCheck ? { ...options, targetCheck: { target: options.target } } : options;
    }

    observeLine(line) {
        if (!this.enabled) return;
        const serial = BULK_SERIAL.exec(line)?.[1].trim();
        if (serial && !/^(?:null|none|unknown)$/i.test(serial)) this.serial = serial;
    }

    confirm(observed) {
        const uid = observed?.uid;
        if (this.pending && (this.serial !== this.pending.serial || this.identity.uid !== uid))
            throw Object.assign(new Error("Could not confirm the same probe and target after the sampling timeout"), {
                code: "SAMPLING_RECOVERY_IDENTITY_UNCONFIRMED"
            });
        this.identity = uid && !/^(?:0+|F+)$/i.test(uid) ? observed : null;
    }

    begin(error) {
        const session = this.session;
        if (
            !this.enabled ||
            !this.identity?.uid ||
            !this.serial ||
            !session._readingSamplingFrame ||
            !session._startCompleted ||
            !session._samplingRequested ||
            session._starting ||
            session.stopped ||
            this.pending ||
            error.code !== "OPENOCD_RPC_TIMEOUT" ||
            !["memory-read", "memory-scatter"].includes(error.details?.operation)
        )
            return false;
        this.pending = {
            serial: this.serial,
            startT: session.clock.sampleNow() - (error.details.elapsedMs ?? 0),
            timeout: serializeError(error)
        };
        this.retiring = session.server;
        return true;
    }

    async reserveRestart() {
        const { clock } = this.session;
        while (!this.session.stopped) {
            const now = clock.monotonicMs();
            this.attempts = this.attempts.filter((time) => now - time < RECOVERY_WINDOW_MS);
            if (this.attempts.length < MAX_RECOVERIES_PER_WINDOW) {
                this.attempts.push(now);
                return true;
            }
            // Keep the lease during a burst of timeouts, but leave the process stopped until a slot is available.
            const delay = Math.ceil(this.attempts[0] + RECOVERY_WINDOW_MS - now);
            await new Promise((resolve) => {
                const finish = () => {
                    clock.cancel(timer);
                    this.cancelWait = null;
                    resolve(undefined);
                };
                const timer = clock.schedule(finish, delay);
                this.cancelWait = finish;
                this.session._status({ key: "live.samplingReconnecting" });
            });
        }
        return false;
    }

    async replaceServer() {
        const session = this.session;
        const retiring = (this.retiring = session.server);
        // End the stalled command and wait for confirmed exit before reopening the probe under the retained lease.
        const closed = await retiring.terminate(retiring.child, false, retiring.waitForExit());
        if (session.stopped) return;
        if (!closed)
            throw Object.assign(new Error("OpenOCD exit has not been confirmed"), {
                code: "PROBE_EXIT_UNCONFIRMED",
                i18nKey: "live.exitUnconfirmed"
            });
        if (!(await this.reserveRestart()) || session.stopped) return;
        session.server = new OpenOcdProcess(session.clock);
        session.connectionFailed = false;
        session.connectionError = null;
        session._startCompleted = false;
        session._speedTuner = new SamplingSpeedTuner({
            options: session.options,
            mode: session.mode,
            clock: session.clock
        });
        this.serial = "";
        await session.start();
    }

    async restart() {
        const session = this.session;
        const { pending } = this;
        try {
            try {
                await this.replaceServer();
            } catch (error) {
                // The same USB probe may reopen while its SWD initialization is still stalled. Allow one
                // more restart within the same budget; identity failures and explicit disconnects remain terminal.
                if (
                    session.stopped ||
                    session.server.listening ||
                    error.code !== "OPENOCD_START_FAILED" ||
                    !error.retryable ||
                    this.serial !== pending.serial
                )
                    throw error;
                await this.replaceServer();
            }
            if (session.stopped) return;
            this.pending = null;
            this.completed++;
            session.handlers.onSampleGap?.({
                startT: pending.startT,
                endT: session.clock.sampleNow(),
                batches: 0,
                sidebar: true,
                reason: "sampling-rpc-timeout"
            });
            session.setSamplingEnabled(session._samplingRequested);
            session._status({ key: session.samplingEnabled ? "sb.sampling" : "sb.stopped" });
        } catch (error) {
            if (session._stopPromise) return;
            const details = { ...error.details, samplingTimeout: pending.timeout };
            this.pending = null;
            session.connectionFailed = false;
            session._abortConnection(Object.assign(error, { details }));
        } finally {
            this.retiring = null;
            this.pending = null;
        }
    }
}

module.exports = { SamplingRecovery };
