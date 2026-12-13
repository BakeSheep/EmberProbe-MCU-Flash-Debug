"use strict";

const { NativeRttStream } = require("../../services/nativeRttStream");
const { scanSlices, SCAN_SLICE_BYTES } = require("../../rttControlBlock");
const { MAX_SERVER_COMMANDS } = require("../../rttControl");

class NativeRttTransport {
    constructor(clock) {
        this.kind = "native-stream";
        this.clock = clock;
        this.maxChannels = MAX_SERVER_COMMANDS;
        this.supportsStallWatchdog = false;
        this.usesHostSend = true;
        this.recoversChannelLostViaStall = true;
        this.updatesExactBlockFromStartResult = true;
        this.pollingIntervalMs = 100;
        this.stream = null;
    }
    async startBlock(session, { block, pollingIntervalMs, isInterrupted }) {
        this.pollingIntervalMs = pollingIntervalMs;
        let failure;
        for (const slice of scanSlices(block, SCAN_SLICE_BYTES)) {
            if (isInterrupted()) return null;
            try {
                return await session.rttControl({ operation: "start", block: slice, pollingIntervalMs });
            } catch (error) {
                if (error?.code === "PROBE_RS_TIMEOUT" && !slice.exact)
                    throw Object.assign(new Error(`RTT control block search stalled: ${error.message}`), {
                        code: "RTT_SCAN_TIMEOUT",
                        details: { address: `0x${slice.address.toString(16)}`, size: slice.size }
                    });
                if (!error?.retryable) throw error;
                failure = error;
            }
        }
        throw failure;
    }
    listChannels(session) {
        return session.rttControl({ operation: "channels" });
    }
    openChannels(session, { up, onOpened, onConnected, onData, onChannelLost }) {
        this.cancelTimers();
        const channels = up.map(({ index }) => index);
        onOpened({ servers: [] });
        this.stream = new NativeRttStream({
            session,
            channels,
            intervalMs: this.pollingIntervalMs,
            clock: this.clock,
            onData,
            onFailure: onChannelLost
        });
        for (const channel of channels) onConnected(channel);
    }
    isChannelConnected(channel) {
        return !!this.stream?.active && this.stream.channels.includes(channel);
    }
    allReceiversReady() {
        return !!this.stream?.active;
    }
    setMode(session, { block, channel, mode }) {
        return session.rttControl({ operation: "setMode", block, channel, mode });
    }
    readTelemetry(session, { block, channels }) {
        return session.rttControl({ operation: "snapshot", block, channels });
    }
    cancelTimers() {
        this.stream?.stop();
        this.stream = null;
    }
    async close(session) {
        this.cancelTimers();
        await session?.rttControl?.({ operation: "stop" }).catch(() => {});
    }
}

module.exports = { NativeRttTransport };
