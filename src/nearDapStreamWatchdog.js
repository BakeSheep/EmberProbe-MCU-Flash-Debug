"use strict";

const { nearDapError } = require("./nearDapTransport");

const MIN_SILENCE_MS = 2500;
const POST_RECOVERY_SILENCE_MS = 2000;
const RECOVERY_WINDOW_MS = 30000;
const MAX_RECOVERIES_IN_WINDOW = 3;
const LINK_WAIT_TIMEOUT_MS = 4000;
const LINK_POLL_INTERVAL_MS = 250;
const MAX_CONSECUTIVE_KEEPALIVE_FAILS = 2;

/**
 * Independent stream liveness watchdog & bounded auto-recovery controller for NearDapSamplingSession.
 *
 * Monitors both periodic keepalive health (without swallowing null/error/non-READY status) AND
 * actual STREAM_DATA arrival timestamps so a dead stream cannot leave the UI stuck at 0 Hz even
 * when PING continues to report READY.
 */
class NearDapStreamWatchdog {
    /**
     * @param {any} session
     */
    constructor(session) {
        this.session = session;
        this._timer = null;
        this._stream = null;
        this._keepaliveMs = 0;
        this._keepaliveIntervalMs = 0;
        this._silenceThresholdMs = MIN_SILENCE_MS;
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

    resetRecoveryWindow() {
        this._recoveryTimestamps = [];
    }

    stop() {
        if (this._timer !== null) {
            this.session.clock.cancel(this._timer);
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
     * @param {{ keepaliveMs?: number, fromRecovery?: boolean }} [options]
     */
    start(stream, { keepaliveMs = 0, fromRecovery = false } = {}) {
        this.stop();
        if (!stream || this.session.stopped || this.session.connectionFailed) return;
        const now = this.session._nowMs();
        const plan = stream.plan;
        const maxFlushMs = Number(plan?.maxFlushMs) > 0 ? Number(plan.maxFlushMs) : 20;
        const periodMs = Number(plan?.periodMs) > 0 ? Number(plan.periodMs) : 0;
        const baseSilence = Math.max(MIN_SILENCE_MS, maxFlushMs * 5, Math.ceil(periodMs * 4));

        this._stream = stream;
        this._keepaliveMs = keepaliveMs > 0 ? keepaliveMs : 0;
        this._keepaliveIntervalMs = this._keepaliveMs > 0 ? Math.max(500, Math.floor(this._keepaliveMs / 3)) : 0;
        this._silenceThresholdMs = baseSilence;
        this._lastDataRxMs = now;
        this._lastKeepaliveMs = now;
        this._consecutiveKeepaliveFails = 0;
        this._awaitingFirstRecoveredBatch = fromRecovery === true;
        this._scheduleNext();
    }

    /**
     * Records arrival of a valid STREAM_DATA batch for the active stream.
     * @param {any} stream
     * @param {number} [rxMs]
     */
    noteStreamData(stream, rxMs) {
        if (this._stream !== stream) return;
        this._lastDataRxMs = typeof rxMs === "number" ? rxMs : this.session._nowMs();
        this._awaitingFirstRecoveredBatch = false;
    }

    _isStreamCurrent(stream) {
        return (
            Boolean(stream) &&
            this._stream === stream &&
            this.session._stream === stream &&
            !this.session.stopped &&
            !this.session.connectionFailed &&
            this.session.samplingEnabled &&
            Boolean(this.session.transport?.isOpen)
        );
    }

    _effectiveSilenceThresholdMs() {
        if (!this._awaitingFirstRecoveredBatch) return this._silenceThresholdMs;
        const periodMs = Number(this._stream?.plan?.periodMs) > 0 ? Number(this._stream.plan.periodMs) : 0;
        const postRecovery = Math.max(POST_RECOVERY_SILENCE_MS, Math.ceil(periodMs * 4));
        return Math.max(1500, Math.min(this._silenceThresholdMs, postRecovery));
    }

    _scheduleNext() {
        if (!this._isStreamCurrent(this._stream) || this._recovering) return;
        if (this._timer !== null) {
            this.session.clock.cancel(this._timer);
            this._timer = null;
        }
        const now = this.session._nowMs();
        const nextKeepalive =
            this._keepaliveIntervalMs > 0 ? this._lastKeepaliveMs + this._keepaliveIntervalMs : Infinity;
        const nextSilence = this._lastDataRxMs + this._effectiveSilenceThresholdMs();
        const dueAt = Math.min(nextKeepalive, nextSilence);
        const delay = Math.max(1, Math.ceil(dueAt - now));
        const targetStream = this._stream;
        this._timer = this.session.clock.schedule(() => {
            this._timer = null;
            void this._onTick(targetStream);
        }, delay);
    }

    async _onTick(stream) {
        if (!this._isStreamCurrent(stream) || this._inFlight || this._recovering) return;
        this._inFlight = true;
        try {
            const now = this.session._nowMs();
            let keepaliveReason = null;
            if (this._keepaliveIntervalMs > 0 && now >= this._lastKeepaliveMs + this._keepaliveIntervalMs) {
                this._lastKeepaliveMs = now;
                keepaliveReason = await this._runKeepalive(stream);
                if (!this._isStreamCurrent(stream)) return;
            }
            const checkNow = this.session._nowMs();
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
            if (this._isStreamCurrent(stream) && !this._recovering) {
                this._scheduleNext();
            }
        }
    }

    async _runKeepalive(stream) {
        const transport = this.session.transport;
        if (!transport) return "keepalive_exhausted";
        try {
            if (this.session.wireless && typeof transport.queryStatus === "function") {
                const updated = await transport.queryStatus();
                if (!this._isStreamCurrent(stream)) return null;
                if (!updated) {
                    this._consecutiveKeepaliveFails++;
                    return this._consecutiveKeepaliveFails >= MAX_CONSECUTIVE_KEEPALIVE_FAILS
                        ? "keepalive_exhausted"
                        : "keepalive_error";
                }
                this.session.statusInfo = updated;
                this._consecutiveKeepaliveFails = 0;
                if (updated.hostReady === false || updated.linkState !== "READY") {
                    return "link_down";
                }
                return null;
            }
            if (typeof transport.streamTargetStats === "function") {
                const stats = await transport.streamTargetStats();
                if (!this._isStreamCurrent(stream)) return null;
                if (!stats) {
                    this._consecutiveKeepaliveFails++;
                    return this._consecutiveKeepaliveFails >= MAX_CONSECUTIVE_KEEPALIVE_FAILS
                        ? "keepalive_exhausted"
                        : "keepalive_error";
                }
                this.session._lastTargetStats = stats;
                this._consecutiveKeepaliveFails = 0;
                if (stats.running === false || (stats.sessionId > 0 && stats.sessionId !== stream.sessionId)) {
                    return "target_stopped";
                }
            }
            return null;
        } catch {
            if (!this._isStreamCurrent(stream)) return null;
            this._consecutiveKeepaliveFails++;
            return this._consecutiveKeepaliveFails >= MAX_CONSECUTIVE_KEEPALIVE_FAILS
                ? "keepalive_exhausted"
                : "keepalive_error";
        }
    }

    _sleep(ms) {
        return new Promise((resolve) => this.session.clock.schedule(resolve, ms));
    }

    async _waitForWirelessLinkReady(stream) {
        const transport = this.session.transport;
        if (!this.session.wireless || typeof transport?.queryStatus !== "function") return true;
        const deadline = this.session._nowMs() + LINK_WAIT_TIMEOUT_MS;
        while (this._isStreamCurrent(stream)) {
            let status = null;
            try {
                status = await transport.queryStatus();
            } catch {
                status = null;
            }
            if (!this._isStreamCurrent(stream)) return false;
            if (status) {
                this.session.statusInfo = status;
                if (status.hostReady !== false && status.linkState === "READY") {
                    return true;
                }
            }
            const remaining = deadline - this.session._nowMs();
            if (remaining <= 0) return false;
            await this._sleep(Math.min(LINK_POLL_INTERVAL_MS, remaining));
        }
        return false;
    }

    async _triggerRecovery(stream, reason) {
        if (this._recovering) return;
        this._recovering = true;
        try {
            await this.session._enqueue(async () => {
                if (!this._isStreamCurrent(stream)) return;
                const batchesBeforeProbe = stream.receivedBatches || 0;
                const gapStartT =
                    this.session._lastDeliveredUs !== null
                        ? Number(this.session._lastDeliveredUs) / 1000
                        : (this.session.clock.sampleNow?.() ?? this.session.clock.now());

                let linkDown =
                    reason === "link_down" || reason === "keepalive_exhausted" || reason === "keepalive_and_silent";
                let targetStopped = reason === "target_stopped";

                if (reason === "data_silent") {
                    const transport = this.session.transport;
                    if (this.session.wireless && typeof transport?.queryStatus === "function") {
                        let status = null;
                        try {
                            status = await transport.queryStatus();
                        } catch {
                            status = null;
                        }
                        if (!this._isStreamCurrent(stream)) return;
                        if (!status || status.hostReady === false || status.linkState !== "READY") {
                            linkDown = true;
                        } else {
                            this.session.statusInfo = status;
                        }
                    }
                    if (!linkDown && typeof transport?.streamHostCtrl === "function" && this.session.wireless) {
                        await transport.streamHostCtrl().catch(() => null);
                    }
                    if (!linkDown && typeof transport?.streamTargetStats === "function") {
                        const stats = await transport.streamTargetStats().catch(() => null);
                        if (!this._isStreamCurrent(stream)) return;
                        if (stats) {
                            this.session._lastTargetStats = stats;
                            if (
                                stats.running === false ||
                                (stats.sessionId > 0 && stats.sessionId !== stream.sessionId)
                            ) {
                                targetStopped = true;
                            }
                        }
                    }
                    if (!this._isStreamCurrent(stream)) return;
                    // If stream batches resumed while probing, keep the healthy stream running.
                    if ((stream.receivedBatches || 0) > batchesBeforeProbe && !linkDown && !targetStopped) {
                        return;
                    }
                }

                const now = this.session._nowMs();
                this._recoveryTimestamps = this._recoveryTimestamps.filter((ts) => now - ts < RECOVERY_WINDOW_MS);
                if (this._recoveryTimestamps.length >= MAX_RECOVERIES_IN_WINDOW) {
                    this.session._handleSessionFailure(
                        nearDapError(
                            "NEARDAP_STREAM_STALLED",
                            `Near-DAP sampling stream stalled (${reason}) after ${MAX_RECOVERIES_IN_WINDOW} recovery attempts in ${Math.round(RECOVERY_WINDOW_MS / 1000)} s`,
                            { i18nKey: "err.NEARDAP_STREAM_STALLED", reason }
                        )
                    );
                    return;
                }

                if (linkDown && this.session.wireless) {
                    const ready = await this._waitForWirelessLinkReady(stream);
                    if (!this._isStreamCurrent(stream)) return;
                    if (!ready) {
                        this.session._handleSessionFailure(
                            nearDapError(
                                "NEARDAP_SLE_LINK",
                                `Near-DAP NearLink wireless link did not recover during sampling (${reason})`,
                                { i18nKey: "neardap.sleLinkNotReady", reason }
                            )
                        );
                        return;
                    }
                }

                this._recoveryTimestamps.push(this.session._nowMs());
                const plan = stream.plan;
                const delivery = stream.delivery;
                if (linkDown || targetStopped) {
                    this.stop();
                    this.session._stream = null;
                    this.session.swd?.invalidateCache();
                } else {
                    await this.session._stopStreamLocked({ discardPending: true }).catch(() => {});
                }
                if (
                    this.session.stopped ||
                    this.session.connectionFailed ||
                    !this.session.samplingEnabled ||
                    this.session._compiled !== plan ||
                    !this.session.transport?.isOpen
                ) {
                    return;
                }
                await this.session._startStreamLocked(plan, {
                    preserveThroughput: true,
                    fromWatchdogRecovery: true
                });
                const gapEndT = Math.max(gapStartT, this.session.clock.sampleNow?.() ?? this.session.clock.now());
                this.session.handlers.onSampleGap?.(
                    { startT: gapStartT, endT: gapEndT, reason: "neardap_stream_recovered" },
                    delivery
                );
            });
        } catch (error) {
            if (!this.session.stopped && !this.session.connectionFailed) {
                this.session._handleSessionFailure(error);
            }
        } finally {
            this._recovering = false;
            if (this._stream && this._isStreamCurrent(this._stream) && this._timer === null) {
                this._scheduleNext();
            }
        }
    }
}

module.exports = {
    NearDapStreamWatchdog,
    MIN_SILENCE_MS,
    POST_RECOVERY_SILENCE_MS,
    RECOVERY_WINDOW_MS,
    MAX_RECOVERIES_IN_WINDOW,
    LINK_WAIT_TIMEOUT_MS,
    LINK_POLL_INTERVAL_MS,
    MAX_CONSECUTIVE_KEEPALIVE_FAILS
};
