"use strict";

function validBytes(bytes, limit) {
    return (
        Array.isArray(bytes) &&
        bytes.length <= limit &&
        bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    );
}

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
        let current = this.channels[0];
        try {
            if (this.session.capabilities?.rttBatch) {
                const result = await this.session.rttControl({ operation: "pollBatch", channels: this.channels });
                if (!this.active) return;
                const chunks = result?.chunks;
                const completed =
                    result?.failedChannel === undefined
                        ? this.channels.length
                        : this.channels.indexOf(result.failedChannel);
                if (!Array.isArray(chunks) || chunks.length !== completed) throw new Error("Invalid native RTT batch");
                let remaining = 4096;
                for (const [index, chunk] of chunks.entries()) {
                    if (chunk?.channel !== this.channels[index] || !validBytes(chunk.bytes, remaining))
                        throw new Error("Invalid native RTT data");
                    remaining -= chunk.bytes.length;
                }
                for (const { channel, bytes } of chunks) {
                    if (!this.active) return;
                    if (bytes.length) this.onData(channel, Buffer.from(bytes));
                }
                if (completed < this.channels.length) {
                    current = this.channels[completed];
                    throw new Error("Native RTT channel read failed");
                }
            } else {
                for (const channel of this.channels) {
                    current = channel;
                    if (!this.active) return;
                    const { bytes } = await this.session.rttControl({ operation: "poll", channel, count: this.count });
                    if (!this.active) return;
                    if (!validBytes(bytes, this.count)) throw new Error("Invalid native RTT data");
                    if (bytes.length) this.onData(channel, Buffer.from(bytes));
                }
            }
        } catch (error) {
            if (this.active) {
                this.stop();
                this.onFailure(current, error);
            }
            return;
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
