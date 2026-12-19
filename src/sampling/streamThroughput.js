"use strict";

const RATE_WINDOW_MS = 1000;
const RATE_WARMUP_MS = 100;

/**
 * Monotonic-anchor sliding window throughput estimator.
 * Avoids batch-size quantization jitter by computing rate over the real elapsed span `now - anchor.t`.
 */
class SlidingWindowThroughput {
    /**
     * @param {() => number} nowMs
     * @param {{ windowMs?: number, warmupMs?: number }} [options]
     */
    constructor(nowMs, { windowMs = RATE_WINDOW_MS, warmupMs = RATE_WARMUP_MS } = {}) {
        this._nowMs = nowMs;
        this.windowMs = windowMs;
        this.warmupMs = warmupMs;
        this.reset();
    }

    reset() {
        this._startedAt = this._nowMs();
        this._buckets = [];
        this._head = 0;
        this._totals = { frames: 0, graphFrames: 0, sidebarFrames: 0, bytes: 0 };
        this.frameHz = 0;
        this.graphHz = 0;
        this.sidebarHz = 0;
        this.bytesPerSecond = 0;
    }

    /**
     * @param {number} frameBytes
     * @param {number} frames
     * @param {number} graphFrames
     * @param {number} sidebarFrames
     */
    record(frameBytes, frames, graphFrames, sidebarFrames) {
        const now = this._nowMs();
        const buckets = this._buckets;
        const totals = this._totals;
        buckets.push({ t: now, frames, graphFrames, sidebarFrames, bytes: frameBytes });
        totals.frames += frames;
        totals.graphFrames += graphFrames;
        totals.sidebarFrames += sidebarFrames;
        totals.bytes += frameBytes;

        const cutoff = now - this.windowMs;
        while (this._head + 1 < buckets.length && buckets[this._head + 1].t <= cutoff) {
            const old = buckets[this._head++];
            totals.frames -= old.frames;
            totals.graphFrames -= old.graphFrames;
            totals.sidebarFrames -= old.sidebarFrames;
            totals.bytes -= old.bytes;
        }
        if (this._head >= 64 && this._head * 2 >= buckets.length) {
            this._buckets = buckets.slice(this._head);
            this._head = 0;
        }

        const count = this._buckets.length - this._head;
        const anchor = this._buckets[this._head];
        if (count >= 2 && now - anchor.t >= this.warmupMs) {
            const spanMs = now - anchor.t;
            const scale = 1000 / spanMs;
            this.frameHz = (totals.frames - anchor.frames) * scale;
            this.graphHz = (totals.graphFrames - anchor.graphFrames) * scale;
            this.sidebarHz = (totals.sidebarFrames - anchor.sidebarFrames) * scale;
            this.bytesPerSecond = Math.round((totals.bytes - anchor.bytes) * scale);
            return;
        }
        const elapsedMs = now - this._startedAt;
        if (elapsedMs >= this.warmupMs) {
            const scale = 1000 / elapsedMs;
            this.frameHz = totals.frames * scale;
            this.graphHz = totals.graphFrames * scale;
            this.sidebarHz = totals.sidebarFrames * scale;
            this.bytesPerSecond = Math.round(totals.bytes * scale);
        }
    }
}

/**
 * Generates strictly increasing microsecond-resolution sample timestamps in milliseconds.
 */
class MonotonicSampleClock {
    /** @param {{ sampleNow?: () => number, now: () => number }} clock */
    constructor(clock) {
        this._clock = clock;
        /** @type {bigint | null} */
        this.lastDeliveredUs = null;
    }

    reset() {
        this.lastDeliveredUs = null;
    }

    /** @param {bigint | null} us */
    advanceToUs(us) {
        if (us !== null && (this.lastDeliveredUs === null || us > this.lastDeliveredUs)) {
            this.lastDeliveredUs = us;
        }
    }

    nextMs() {
        const rawUs = BigInt(Math.round((this._clock.sampleNow?.() ?? this._clock.now()) * 1000));
        this.lastDeliveredUs =
            this.lastDeliveredUs === null || rawUs > this.lastDeliveredUs ? rawUs : this.lastDeliveredUs + 1n;
        return Number(this.lastDeliveredUs) / 1000;
    }

    lastMsOrNow() {
        return this.lastDeliveredUs !== null
            ? Number(this.lastDeliveredUs) / 1000
            : (this._clock.sampleNow?.() ?? this._clock.now());
    }
}

module.exports = {
    RATE_WINDOW_MS,
    RATE_WARMUP_MS,
    SlidingWindowThroughput,
    MonotonicSampleClock
};
