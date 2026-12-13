"use strict";

const { MAX_SERVER_COMMANDS } = require("../../rttControl");

class XrDapRttTransport {
    constructor(clock, control, enqueue) {
        this.kind = "native-stream";
        this.clock = clock;
        this.control = control;
        this.enqueue = enqueue;
        this.maxChannels = MAX_SERVER_COMMANDS;
        this.supportsStallWatchdog = false;
        this.usesHostSend = true;
        this.usesTargetEpochControl = true;
        this.recoversChannelLostViaStall = true;
        this.recoverableChannelLostCodes = Object.freeze(["RTT_INVALID_LAYOUT", "RTT_IDENTITY_CHANGED", "XRDAP_ITEM"]);
        this.channels = [];
    }
    startBlock(_session, { pollingIntervalMs, isInterrupted }) {
        this.intervalMs = Math.max(5, pollingIntervalMs);
        return isInterrupted() ? null : this.control("start");
    }
    listChannels() {
        return this.control("channels");
    }
    openChannels(_session, { up, onOpened, onConnected, onData, onChannelLost, isActive }) {
        this.cancelTimers();
        const channels = up.map(({ index }) => index);
        this.channels = channels;
        const active = () => this.channels === channels && isActive();
        const schedule = (index) => {
            this.timer = this.clock.schedule(() => {
                this.timer = null;
                void this.enqueue(() => poll(index));
            }, this.intervalMs);
        };
        const poll = async (index) => {
            if (!active()) return;
            const channel = channels[index];
            try {
                const { output } = await this.control("poll", { channels: [channel] });
                if (!active()) return;
                for (const { index, data } of output) onData(index, Buffer.from(data));
                schedule((index + 1) % channels.length);
            } catch (error) {
                if (active()) onChannelLost(channel, error);
            }
        };
        onOpened({ servers: [] });
        for (const channel of channels) onConnected(channel);
        schedule(0);
    }
    isChannelConnected(channel) {
        return this.channels.includes(channel);
    }
    allReceiversReady() {
        return this.channels.length > 0;
    }
    setMode(_session, { channel, mode }) {
        return this.control("setMode", { channel, mode });
    }
    readTelemetry(_session, { channels }) {
        return this.control("snapshot", { channels });
    }
    cancelTimers() {
        if (this.timer != null) this.clock.cancel(this.timer);
        this.timer = null;
        this.channels = [];
    }
    async close(session) {
        this.cancelTimers();
        await session?.rttControl?.({ operation: "stop" }).catch(() => {});
    }
}

module.exports = { XrDapRttTransport };
