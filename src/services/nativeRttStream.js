"use strict";

// A single poll loop on the same session. The helper processes bounded reads alongside sampling commands.
class NativeRttStream {
    constructor({ session, channels, intervalMs, clock, onData, onFailure }) {
        this.session = session;
        this.channels = channels;
        this.intervalMs = intervalMs;
        this.clock = clock;
        this.onData = onData;
        this.onFailure = onFailure;
        this.count = Math.floor(4096 / channels.length);
        this.active = true;
        this.schedule(0);
    }

    schedule(delay) {
        this.timer = this.clock.schedule(() => {
            this.timer = null;
            void this.poll();
        }, delay);
    }

    async poll() {
        const started = this.clock.monotonicMs();
        for (const channel of this.channels) {
            if (!this.active) return;
            try {
                const { bytes } = await this.session.rttControl({ operation: "poll", channel, count: this.count });
                if (!this.active) return;
                if (
                    !Array.isArray(bytes) ||
                    bytes.length > this.count ||
                    bytes.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
                )
                    throw new Error("Invalid native RTT data");
                if (bytes.length) this.onData(channel, Buffer.from(bytes));
            } catch (error) {
                if (this.active) {
                    this.stop();
                    this.onFailure(channel, error);
                }
                return;
            }
        }
        if (this.active) this.schedule(Math.max(1, this.intervalMs - (this.clock.monotonicMs() - started)));
    }

    stop() {
        this.active = false;
        if (this.timer !== null) this.clock.cancel(this.timer);
        this.timer = null;
    }
}

module.exports = { NativeRttStream };
