"use strict";

const MIN_SILENCE_MS = 2500;
const POST_RECOVERY_SILENCE_MS = 2000;
const RECOVERY_WINDOW_MS = 30000;
const MAX_RECOVERIES_IN_WINDOW = 3;
const LINK_WAIT_TIMEOUT_MS = 4000;
const LINK_POLL_INTERVAL_MS = 250;
const MAX_CONSECUTIVE_KEEPALIVE_FAILS = 2;

/**
 * Transport-agnostic stream liveness watchdog & bounded auto-recovery controller.
 *
 * Monitors both periodic keepalive health and actual stream batch arrival timestamps so a dead
 * stream cannot leave the UI stuck at 0 Hz even when control pings still succeed.
 */
class StreamLivenessWatchdog {
    /**
     * @param {{
     *   clock: { schedule: (fn: () => void, ms: number) => any, cancel: (handle: any) => void, monotonicMs?: () => number, now: () => number },
     *   isCurrent: (stream: any) => boolean,
     *   runKeepalive: (stream: any) => Promise<"ok" | "error" | "link_down" | "target_stopped">,
     *   recover: (stream: any, reason: string, exhausted: boolean) => Promise<void>,
     *   onFatal: (error: Error) => void,
     *   minSilenceMs?: number,
     *   postRecoverySilenceMs?: number,
     *   recoveryWindowMs?: number,
     *   maxRecoveriesInWindow?: number,
     *   maxConsecutiveKeepaliveFails?: number
     * }} adapter
     */
    constructor(adapter) {
        this._adapter = adapter;
        this._minSilenceMs = adapter.minSilenceMs ?? MIN_SILENCE_MS;
        this._postRecoverySilenceMs = adapter.postRecoverySilenceMs ?? POST_RECOVERY_SILENCE_MS;
        this._recoveryWindowMs = adapter.recoveryWindowMs ?? RECOVERY_WINDOW_MS;
        this._maxRecoveries = adapter.maxRecoveriesInWindow ?? MAX_RECOVERIES_IN_WINDOW;
        this._maxKeepaliveFails = adapter.maxConsecutiveKeepaliveFails ?? MAX_CONSECUTIVE_KEEPALIVE_FAILS;

        this._timer = null;
        this._stream = null;
        this._keepaliveMs = 0;
        this._keepaliveIntervalMs = 0;
        this._silenceThresholdMs = this._minSilenceMs;
        this._lastDataRxMs = 0;
        this._lastKeepaliveMs = 0;
        this._consecutiveKeepaliveFails = 0;
        this._inFlight = false;
        this._recovering = false;
        this._awaitingFirstRecoveredBatch = false;
        this._recoveryTimestamps = [];
    }

    get recovering() {
        return this._recovering;
    }

    _nowMs() {
        return this._adapter.clock.monotonicMs?.() ?? this._adapter.clock.now();
    }

    resetRecoveryWindow() {
        this._recoveryTimestamps = [];
    }

    recordRecoveryAttempt() {
        this._recoveryTimestamps.push(this._nowMs());
    }

    isRecoveryBudgetExhausted() {
        const now = this._nowMs();
        this._recoveryTimestamps = this._recoveryTimestamps.filter((ts) => now - ts < this._recoveryWindowMs);
        return this._recoveryTimestamps.length >= this._maxRecoveries;
    }

    stop() {
        if (this._timer !== null) {
            this._adapter.clock.cancel(this._timer);
            this._timer = null;
        }
        this._stream = null;
        this._inFlight = false;
        this._consecutiveKeepaliveFails = 0;
        this._awaitingFirstRecoveredBatch = false;
    }

    /**
     * Starts monitoring a newly activated hardware stream.
     * @param {any} stream
     * @param {{ keepaliveMs?: number, fromRecovery?: boolean, maxFlushMs?: number, periodMs?: number }} [options]
     */
    start(stream, { keepaliveMs = 0, fromRecovery = false, maxFlushMs = 20, periodMs = 0 } = {}) {
        this.stop();
        if (!stream || !this._adapter.isCurrent(stream)) return;
        const now = this._nowMs();
        const flushMs = Number(maxFlushMs) > 0 ? Number(maxFlushMs) : 20;
        const period = Number(periodMs) > 0 ? Number(periodMs) : 0;
        const baseSilence = Math.max(this._minSilenceMs, flushMs * 5, Math.ceil(period * 4));

        this._stream = stream;
        this._keepaliveMs = keepaliveMs > 0 ? keepaliveMs : 0;
        this._keepaliveIntervalMs = this._keepaliveMs > 0 ? Math.max(500, Math.floor(this._keepaliveMs / 3)) : 0;
        this._silenceThresholdMs = baseSilence;
        this._lastDataRxMs = now;
        this._lastKeepaliveMs = now;
        this._consecutiveKeepaliveFails = 0;
        this._awaitingFirstRecoveredBatch = fromRecovery === true;
        this._periodMs = period;
        this._scheduleNext();
    }

    /**
     * Records arrival of a valid data batch for the active stream.
     * @param {any} stream
     * @param {number} [rxMs]
     */
    noteStreamData(stream, rxMs) {
        if (this._stream !== stream) return;
        this._lastDataRxMs = typeof rxMs === "number" ? rxMs : this._nowMs();
        this._awaitingFirstRecoveredBatch = false;
    }

    _isCurrent(stream) {
        return Boolean(stream) && this._stream === stream && this._adapter.isCurrent(stream);
    }

    _effectiveSilenceThresholdMs() {
        if (!this._awaitingFirstRecoveredBatch) return this._silenceThresholdMs;
        const postRecovery = Math.max(this._postRecoverySilenceMs, Math.ceil((this._periodMs || 0) * 4));
        return Math.max(1500, Math.min(this._silenceThresholdMs, postRecovery));
    }

    _scheduleNext() {
        if (!this._isCurrent(this._stream) || this._recovering) return;
        if (this._timer !== null) {
            this._adapter.clock.cancel(this._timer);
            this._timer = null;
        }
        const now = this._nowMs();
        const nextKeepalive =
            this._keepaliveIntervalMs > 0 ? this._lastKeepaliveMs + this._keepaliveIntervalMs : Infinity;
        const nextSilence = this._lastDataRxMs + this._effectiveSilenceThresholdMs();
        const dueAt = Math.min(nextKeepalive, nextSilence);
        const delay = Math.max(1, Math.ceil(dueAt - now));
        const targetStream = this._stream;
        this._timer = this._adapter.clock.schedule(() => {
            this._timer = null;
            void this._onTick(targetStream);
        }, delay);
    }

    async _onTick(stream) {
        if (!this._isCurrent(stream) || this._inFlight || this._recovering) return;
        this._inFlight = true;
        try {
            const now = this._nowMs();
            let keepaliveReason = null;
            if (this._keepaliveIntervalMs > 0 && now >= this._lastKeepaliveMs + this._keepaliveIntervalMs) {
                this._lastKeepaliveMs = now;
                let verdict = "error";
                try {
                    verdict = await this._adapter.runKeepalive(stream);
                } catch {
                    verdict = "error";
                }
                if (!this._isCurrent(stream)) return;
                if (verdict === "ok") {
                    this._consecutiveKeepaliveFails = 0;
                } else if (verdict === "link_down" || verdict === "target_stopped") {
                    this._consecutiveKeepaliveFails = 0;
                    keepaliveReason = verdict;
                } else {
                    this._consecutiveKeepaliveFails++;
                    keepaliveReason =
                        this._consecutiveKeepaliveFails >= this._maxKeepaliveFails
                            ? "keepalive_exhausted"
                            : "keepalive_error";
                }
            }
            const checkNow = this._nowMs();
            const dataSilent = checkNow - this._lastDataRxMs >= this._effectiveSilenceThresholdMs();
            if (
                keepaliveReason === "link_down" ||
                keepaliveReason === "target_stopped" ||
                keepaliveReason === "keepalive_exhausted"
            ) {
                await this._triggerRecovery(stream, keepaliveReason);
                return;
            }
            if (keepaliveReason === "keepalive_error" && dataSilent) {
                await this._triggerRecovery(stream, "keepalive_and_silent");
                return;
            }
            if (dataSilent) {
                await this._triggerRecovery(stream, "data_silent");
            }
        } finally {
            this._inFlight = false;
            if (this._isCurrent(stream) && !this._recovering) {
                this._scheduleNext();
            }
        }
    }

    async _triggerRecovery(stream, reason) {
        if (this._recovering) return;
        this._recovering = true;
        try {
            await this._adapter.recover(stream, reason, this.isRecoveryBudgetExhausted());
        } catch (error) {
            this._adapter.onFatal?.(error);
        } finally {
            this._recovering = false;
            if (this._stream && this._isCurrent(this._stream) && this._timer === null) {
                this._scheduleNext();
            }
        }
    }
}

module.exports = {
    StreamLivenessWatchdog,
    MIN_SILENCE_MS,
    POST_RECOVERY_SILENCE_MS,
    RECOVERY_WINDOW_MS,
    MAX_RECOVERIES_IN_WINDOW,
    LINK_WAIT_TIMEOUT_MS,
    LINK_POLL_INTERVAL_MS,
    MAX_CONSECUTIVE_KEEPALIVE_FAILS
};
