"use strict";

const net = require("net");
const { scanSlices } = require("../../rttControlBlock");
const { MAX_SERVER_COMMANDS, MAX_WRITE_BYTES } = require("../../rttControl");
const { findFreePort } = require("../../liveWatch");

const CONNECT_FIRST_DELAY_MS = 25;
const CONNECT_BACKOFF_FACTOR = 2;
const CONNECT_MAX_DELAY_MS = 400;
const CONNECT_MAX_ATTEMPTS = 20;

const rttError = (code, message, details) =>
    Object.assign(new Error(message), { code, ...(details ? { details } : {}) });

/**
 * OpenOCD RTT transport: binds local TCP ports via `rtt server start`, connects sockets with backoff,
 * and sends control/descriptor transactions over the host session's `rttControl` channel.
 */
class OpenOcdRttTransport {
    /**
     * @param {{ clock: any, net?: any, findFreePort?: Function }} options
     */
    constructor(options) {
        this.kind = "tcp";
        this.supportsStallWatchdog = true;
        this.maxChannels = MAX_SERVER_COMMANDS;
        this.clock = options.clock;
        this.net = options.net || net;
        this._findFreePort = options.findFreePort || findFreePort;
        this._usesDefaultPortFinder = !options.findFreePort;
        this._sockets = new Map();
        this._pendingSockets = new Set();
        this._connectTimers = new Map();
        this._servers = [];
    }

    servers() {
        return this._servers.map((server) => ({ ...server }));
    }

    isChannelConnected(channel) {
        const socket = this._sockets.get(channel);
        return !!socket && !socket.destroyed;
    }

    allReceiversReady() {
        return this._servers.every((server) => this.isChannelConnected(server.channel));
    }

    async startBlock(session, { block, pollingIntervalMs, isInterrupted }) {
        let failure = null;
        for (const slice of scanSlices(block)) {
            if (isInterrupted()) return null;
            try {
                return await session.rttControl({ operation: "start", block: slice, pollingIntervalMs });
            } catch (error) {
                if (error?.code === "OPENOCD_RPC_TIMEOUT" && !slice.exact)
                    throw rttError("RTT_SCAN_TIMEOUT", `RTT control block search stalled: ${error.message}`, {
                        address: `0x${slice.address.toString(16)}`,
                        size: slice.size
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

    // `rtt server start` couples a port to one channel number in both directions, so input for a differently numbered
    // down channel needs a server of its own. Its up data, if that channel has any, is read and dropped.
    _serverPlan(up, down = []) {
        const inputs = new Set(up.map((channel) => channel.downChannel));
        for (const channel of up) inputs.delete(channel.index);
        const plan = [
            ...up.map((channel) => ({ channel: channel.index })),
            ...[...inputs]
                .filter((index) => down.some((channel) => channel.index === index && channel.size > 0))
                .map((channel) => ({ channel, inputOnly: true }))
        ];
        if (plan.length > MAX_SERVER_COMMANDS)
            throw rttError("RTT_INVALID_CHANNELS", `RTT uses at most ${MAX_SERVER_COMMANDS} channel servers`);
        return plan;
    }

    async openChannels(session, { up, down = [], onOpened, isActive, onConnected, onData, onChannelLost }) {
        const servers = [];
        const usedPorts = new Set();
        for (const entry of this._serverPlan(up, down)) {
            let port = null;
            let lastCandidate = null;
            for (let attempt = 0; attempt < 8; attempt++) {
                const candidate = await this._findFreePort();
                if (!candidate) break;
                lastCandidate = candidate;
                if (!usedPorts.has(candidate)) {
                    port = candidate;
                    usedPorts.add(candidate);
                    break;
                }
                if (!this._usesDefaultPortFinder) break;
            }
            if (!port && !this._usesDefaultPortFinder) port = lastCandidate;
            if (!port) throw rttError("RTT_PORT_UNAVAILABLE", "No free local port for an RTT server");
            servers.push({ port, ...entry });
        }
        try {
            await session.rttControl({ operation: "serverStart", servers });
        } catch (error) {
            const started = servers.slice(0, error?.details?.executed ?? 0);
            if (started.length)
                await session
                    .rttControl({ operation: "serverStop", ports: started.map((server) => server.port) })
                    .catch(() => {});
            throw error;
        }
        this._servers = servers;
        const snapshot = this.servers();
        onOpened?.({ servers: snapshot });
        for (const server of servers) {
            this._connectChannel(server, { isActive, onConnected, onData, onChannelLost });
        }
        return { servers: snapshot };
    }

    _connectChannel(server, { isActive, onConnected, onData, onChannelLost }) {
        let attempts = 0;
        const attempt = () => {
            if (!isActive()) return;
            const socket = this.net.connect({ host: "127.0.0.1", port: server.port });
            this._pendingSockets.add(socket);
            socket.setNoDelay?.(true);
            socket.on("connect", () => {
                this._pendingSockets.delete(socket);
                if (!isActive()) {
                    socket.destroy();
                    return;
                }
                attempts = 0;
                this._sockets.set(server.channel, socket);
                onConnected(server.channel);
            });
            socket.on("data", (chunk) => {
                if (server.inputOnly) return;
                onData(server.channel, chunk);
            });
            socket.on("error", () => {});
            socket.on("close", () => {
                this._pendingSockets.delete(socket);
                if (this._sockets.get(server.channel) === socket) this._sockets.delete(server.channel);
                if (!isActive()) return;
                attempts++;
                if (attempts > CONNECT_MAX_ATTEMPTS) {
                    onChannelLost(server.channel);
                    return;
                }
                const delayMs = Math.min(
                    CONNECT_FIRST_DELAY_MS * CONNECT_BACKOFF_FACTOR ** (attempts - 1),
                    CONNECT_MAX_DELAY_MS
                );
                this._connectTimers.set(
                    server.channel,
                    this.clock.schedule(() => {
                        this._connectTimers.delete(server.channel);
                        attempt();
                    }, delayMs)
                );
            });
        };
        attempt();
    }

    write(downChannel, data, { displayChannel = downChannel, hasDownBuffer = true } = {}) {
        const socket = this._sockets.get(downChannel);
        if (!socket || socket.destroyed)
            throw rttError("RTT_CHANNEL_DISCONNECTED", `RTT channel ${downChannel} has no data connection`, {
                channel: displayChannel
            });
        if (!hasDownBuffer)
            throw rttError("RTT_INPUT_UNAVAILABLE", `RTT channel ${downChannel} has no down buffer`, {
                channel: displayChannel
            });
        if (socket.writableNeedDrain)
            throw rttError("RTT_INPUT_BUSY", `RTT channel ${displayChannel} is still sending input`, {
                channel: displayChannel
            });
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""), "utf8");
        if (bytes.length > MAX_WRITE_BYTES)
            throw rttError("RTT_WRITE_TOO_LARGE", `RTT input is limited to ${MAX_WRITE_BYTES} bytes per line`, {
                channel: displayChannel,
                bytes: bytes.length,
                maxBytes: MAX_WRITE_BYTES
            });
        if (!bytes.length) return 0;
        socket.write(bytes);
        return bytes.length;
    }

    setMode(session, { block, channel, mode }) {
        return session.rttControl({ operation: "setMode", block, channel, mode });
    }

    readTelemetry(session, { block, channels }) {
        return session.rttControl({ operation: "snapshot", block, channels });
    }

    cancelTimers() {
        for (const timer of this._connectTimers.values()) this.clock.cancel(timer);
        this._connectTimers.clear();
    }

    async close(session) {
        this.cancelTimers();
        for (const socket of this._sockets.values()) socket.destroy();
        for (const socket of this._pendingSockets) socket.destroy();
        this._pendingSockets.clear();
        this._sockets.clear();
        const servers = this._servers;
        this._servers = [];
        if (session?.rttControl) {
            if (servers.length)
                await session
                    .rttControl({
                        operation: "serverStop",
                        ports: servers.map((server) => server.port)
                    })
                    .catch(() => {});
            await session.rttControl({ operation: "stop" }).catch(() => {});
        }
    }
}

module.exports = {
    OpenOcdRttTransport,
    CONNECT_FIRST_DELAY_MS,
    CONNECT_BACKOFF_FACTOR,
    CONNECT_MAX_DELAY_MS,
    CONNECT_MAX_ATTEMPTS,
    MAX_WRITE_BYTES
};
