"use strict";
const fs = require("fs");
const net = require("net");

const SUB = "\x1a";

class FakeOpenOcdServer {
    constructor() {
        this.server = null;
        this.port = 0;
        this.commands = [];
        this.responses = [];
        this.memory = new Map();
        this.sockets = new Set();
        this.state = "running";
        this.readLatencyMs = 0;
        this.rejectBatchCommand = false;
        this.transientFailures = 0;
        this.timeoutNext = false;
        this.activeInFlight = 0;
        this.maxInFlight = 0;
        // Emulates Cortex-M7/AHB-AP byte lanes that acknowledge but discard 8/16-bit writes.
        this.dropNarrowWrites = false;
        this.scatterVersion = null;
        this.scatterFailures = 0;
        this.scatterReply = null;
        // RTT emulation of the bundled OpenOCD: setup registers the block, start searches once and fails while
        // rttBlockPresent is false, and channels lists the configured channels until stop. rttSupported=false
        // emulates an OpenOCD build without the rtt command set.
        this.rtt = null;
        this.rttStarted = false;
        this.rttBlockPresent = true;
        this.rttChannels = "Channels: up=0, down=0\nUp-channels:\nDown-channels:\n";
        this.rttServers = [];
        this.rttPollingIntervalMs = null;
        // `rtt channels` returns what it printed as its error when a channel's name cannot be read.
        this.rttChannelsTruncated = false;
        this.rttSupported = true;
        // Opt-in adaptive adapter speed simulation (null keeps legacy FakeOpenOcdServer behavior).
        this.adapterSpeedKhz = null;
        this.targetType = "cortex_m";
        this.transport = "swd";
        this.cpuid = 0x410fc241;
        this.readCmdName = "read_memory";
        this.speedMap = null;
        this.onSpeedLog = null;
        this.speedReadBehavior = null;
        this.targetNotExamined = false;
        this.onExamine = null;
        this._reportedSpeedKhz = null;
        this._requestedSpeedKhz = null;
    }

    seed(address, bytes) {
        bytes.forEach((byte, index) => this.memory.set((address + index) >>> 0, byte & 0xff));
    }

    bytes(address, count, corruptCpuid = false) {
        return Array.from({ length: count }, (_, index) => {
            const byteAddr = (address + index) >>> 0;
            if (
                this.adapterSpeedKhz !== null &&
                byteAddr >= 0xe000ed00 &&
                byteAddr < 0xe000ed04 &&
                (corruptCpuid || !this.memory.has(byteAddr))
            ) {
                const word = corruptCpuid ? (this.cpuid ^ 0x10) >>> 0 : this.cpuid >>> 0;
                return (word >>> ((byteAddr - 0xe000ed00) * 8)) & 0xff;
            }
            return this.memory.get(byteAddr) || 0;
        });
    }

    async start() {
        this.server = net.createServer((socket) => {
            this.sockets.add(socket);
            let pending = "";
            socket.setEncoding("latin1");
            socket.on("close", () => this.sockets.delete(socket));
            // Closing a client may reset the transport; other errors must fail the test.
            socket.on("error", (error) => {
                if (!["ECONNRESET", "ECONNABORTED", "EPIPE"].includes(error.code)) throw error;
            });
            socket.on("data", (chunk) => {
                pending += chunk;
                let boundary;
                while ((boundary = pending.indexOf(SUB)) >= 0) {
                    const command = pending.slice(0, boundary).trim();
                    pending = pending.slice(boundary + 1);
                    if (command) this._handle(socket, command);
                }
            });
        });
        await new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", resolve);
        });
        this.port = this.server.address().port;
        return this.port;
    }

    async _handle(socket, command) {
        this.activeInFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.activeInFlight);
        try {
            if (this.readLatencyMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, this.readLatencyMs));
            }
            if (this.timeoutNext) {
                this.timeoutNext = false;
                return;
            }
            const prefix = "set _ep_rc [catch {";
            const suffix = "} _ep_msg]";
            const hasWrapper = command.startsWith(prefix) && command.indexOf(suffix, prefix.length) >= 0;
            const boundary = hasWrapper ? command.indexOf(suffix, prefix.length) : -1;
            const inner = hasWrapper ? command.slice(prefix.length, boundary) : command;
            let behavior = null;
            if (
                this.adapterSpeedKhz !== null &&
                this.speedReadBehavior &&
                /^(?:emberprobe_read_scatter\s+(?!version$)|join\s+\[list|(?:ocd_)?read_memory\s+)/i.test(inner)
            ) {
                behavior = this.speedReadBehavior(
                    this.adapterSpeedKhz,
                    this._requestedSpeedKhz ?? this.adapterSpeedKhz,
                    inner
                );
                if (behavior?.logLine) this.onSpeedLog?.(behavior.logLine);
                if (behavior?.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, behavior.latencyMs));
                if (behavior?.timeout) return;
            }
            if (hasWrapper) {
                const result = this._execute(inner, behavior);
                const responseFile = command.match(/set _ep_file \[open "([^"]+)" w\]/);
                if (responseFile) {
                    const targetPath = responseFile[1].replace(/\\\\/g, "\\");
                    fs.writeFileSync(targetPath, `${result.ok ? 0 : 1}\n${result.response}`);
                    this.responses.push("");
                    socket.write(SUB);
                } else {
                    const response = (result.ok ? "EP_OK:" : "EP_ERR:") + result.response;
                    this.responses.push(response);
                    socket.write(response + SUB);
                }
                return;
            }
            const result = this._execute(command, behavior);
            this.responses.push(result.response);
            socket.write(result.response + SUB);
        } finally {
            this.activeInFlight--;
        }
    }

    _executeRead(command, behavior = null) {
        const read = command.match(/^(?:ocd_)?read_memory\s+(0x[0-9a-f]+)\s+(8|16|32)\s+(\d+)$/i);
        if (!read) return null;
        if (this.targetNotExamined && read[1].toLowerCase() === "0xe000ed00")
            return { ok: false, response: "Target not examined yet" };
        if (behavior?.fail) return { ok: false, response: behavior.errorMessage || "target memory read failed" };
        if (this.transientFailures > 0) {
            this.transientFailures--;
            return { ok: false, response: "target memory read failed" };
        }
        const elementBytes = Number(read[2]) / 8;
        const raw = this.bytes(parseInt(read[1], 16), Number(read[3]) * elementBytes, !!behavior?.corruptCpuid);
        const values = [];
        for (let offset = 0; offset < raw.length; offset += elementBytes) {
            let value = 0;
            for (let index = 0; index < elementBytes; index++) value += raw[offset + index] * 2 ** (index * 8);
            values.push("0x" + (value >>> 0).toString(16));
        }
        return { ok: true, response: values.join(" ") };
    }

    _execute(command, behavior = undefined) {
        const capture = command.match(/^capture \{(adapter speed \d+)\}$/);
        if (capture) command = capture[1];
        this.commands.push(command);
        if (this.adapterSpeedKhz !== null) {
            if (command.startsWith("set _ep_t [target current];")) {
                return {
                    ok: true,
                    response: [this.targetType, this.transport, this.readCmdName].join("\n")
                };
            }
            const speedMatch = command.match(/^adapter speed(?:\s+(\d+))?$/i);
            if (speedMatch) {
                let capturedLog = "";
                if (speedMatch[1] !== undefined) {
                    const requested = Number(speedMatch[1]);
                    this._requestedSpeedKhz = requested;
                    const mapped = this.speedMap ? this.speedMap(requested) : null;
                    if (mapped?.logLine) {
                        if (capture) capturedLog = mapped.logLine + "\n";
                        else this.onSpeedLog?.(mapped.logLine);
                    }
                    if (mapped?.reject) return { ok: false, response: "unable to set adapter speed" };
                    this.adapterSpeedKhz = mapped?.actualKhz ?? requested;
                    this._reportedSpeedKhz = mapped?.reportedKhz ?? this.adapterSpeedKhz;
                }
                return {
                    ok: true,
                    response: `${capturedLog}adapter speed: ${this._reportedSpeedKhz ?? this.adapterSpeedKhz} kHz`
                };
            }
            if (
                behavior === undefined &&
                this.speedReadBehavior &&
                /^(?:emberprobe_read_scatter\s+(?!version$)|join\s+\[list|(?:ocd_)?read_memory\s+)/i.test(command)
            ) {
                behavior = this.speedReadBehavior(
                    this.adapterSpeedKhz,
                    this._requestedSpeedKhz ?? this.adapterSpeedKhz,
                    command
                );
                if (behavior?.logLine) this.onSpeedLog?.(behavior.logLine);
            }
        }
        if (command === "info commands *read_memory") return { ok: true, response: "ocd_read_memory read_memory" };
        if (command === "info commands *write_memory") return { ok: true, response: "ocd_write_memory write_memory" };
        if (command === "emberprobe_read_scatter version") {
            return this.scatterVersion === null
                ? { ok: false, response: 'invalid command name "emberprobe_read_scatter"' }
                : { ok: true, response: this.scatterVersion };
        }
        if (command.startsWith("emberprobe_read_scatter ")) {
            if (behavior?.fail) return { ok: false, response: behavior.errorMessage || "scatter memory read failed" };
            if (this.scatterFailures > 0) {
                this.scatterFailures--;
                return { ok: false, response: "scatter memory read failed" };
            }
            if (this.scatterReply !== null) return { ok: true, response: this.scatterReply };
            const segments = [...command.matchAll(/\{(0x[0-9a-f]+) (8|16|32) (\d+)\}/g)];
            const sizes = segments.map((match) => (Number(match[2]) / 8) * Number(match[3]));
            if (!segments.length || segments.length > 64 || sizes.reduce((a, b) => a + b, 0) > 4096)
                return { ok: false, response: "scatter limits exceeded" };
            return {
                ok: true,
                response: segments
                    .map((match, index) =>
                        Buffer.from(
                            this.bytes(parseInt(match[1], 16), sizes[index], !!behavior?.corruptCpuid)
                        ).toString("hex")
                    )
                    .join("\n")
            };
        }
        if (command.startsWith("join [list")) {
            if (this.rejectBatchCommand) {
                return { ok: false, response: 'invalid command name "join"' };
            }
            if (behavior?.fail) return { ok: false, response: behavior.errorMessage || "target memory read failed" };
            if (this.transientFailures > 0) {
                this.transientFailures--;
                return { ok: false, response: "target memory read failed" };
            }
            const innerCommands = [];
            const re = /\[((?:ocd_)?read_memory\s+[^\]]+)\]/g;
            let m;
            while ((m = re.exec(command)) !== null) {
                innerCommands.push(m[1]);
            }
            if (innerCommands.length === 0) {
                return { ok: false, response: "invalid batch command syntax" };
            }
            const results = [];
            for (const subCmd of innerCommands) {
                const res = this._executeRead(subCmd, behavior);
                if (!res || !res.ok) return res || { ok: false, response: "unknown batch subcmd" };
                results.push(res.response);
            }
            return { ok: true, response: results.join("\n") };
        }
        const readRes = this._executeRead(command, behavior);
        if (readRes) return readRes;
        const write = command.match(/^(?:ocd_)?write_memory\s+(0x[0-9a-f]+)\s+(8|16|32)\s+\{([^}]*)\}$/i);
        if (write) {
            const elementBytes = Number(write[2]) / 8;
            const elements = write[3]
                .trim()
                .split(/\s+/)
                .filter(Boolean)
                .map((value) => Number.parseInt(value, 0) >>> 0);
            const values = [];
            for (const element of elements) {
                for (let index = 0; index < elementBytes; index++) values.push((element >>> (index * 8)) & 0xff);
            }
            if (!(this.dropNarrowWrites && elementBytes < 4)) this.seed(parseInt(write[1], 16), values);
            return { ok: true, response: "" };
        }
        if (command === "[target current] curstate") return { ok: true, response: this.state };
        if (/^(?:catch\s*\{\s*)?\[target current\] arp_examine(?:\s*\})?$/.test(command)) {
            this.onExamine?.(this.adapterSpeedKhz);
            return { ok: true, response: "0" };
        }
        if (/^rtt /.test(command)) {
            if (!this.rttSupported) return { ok: false, response: 'invalid command name "rtt"' };
            const setup = command.match(/^rtt setup (0x[0-9a-f]+) (\d+) "SEGGER RTT"$/i);
            if (setup) {
                this.rtt = { address: parseInt(setup[1], 16), size: Number(setup[2]) };
                return { ok: true, response: "" };
            }
            const interval = command.match(/^rtt polling_interval (\d+)$/);
            if (interval) {
                this.rttPollingIntervalMs = Number(interval[1]);
                return { ok: true, response: "" };
            }
            if (command === "rtt start") {
                // OpenOCD logs the miss; its Tcl result stays empty.
                if (!this.rttBlockPresent) return { ok: false, response: "" };
                this.rttStarted = true;
                return { ok: true, response: "" };
            }
            if (command === "rtt stop") {
                this.rttStarted = false;
                return { ok: true, response: "" };
            }
            if (command === "rtt channels") {
                if (!this.rttStarted) return { ok: false, response: "rtt: Control block not available" };
                return { ok: !this.rttChannelsTruncated, response: this.rttChannels };
            }
            const serverStart = command.match(/^rtt server start (\d+) (\d+)$/);
            if (serverStart) {
                this.rttServers.push({ port: Number(serverStart[1]), channel: Number(serverStart[2]) });
                return { ok: true, response: "" };
            }
            const serverStop = command.match(/^rtt server stop (\d+)$/);
            if (serverStop) {
                const port = Number(serverStop[1]);
                this.rttServers = this.rttServers.filter((server) => server.port !== port);
                return { ok: true, response: "" };
            }
        }
        if (command === "halt") {
            this.state = "halted";
            return { ok: true, response: "" };
        }
        if (command === "resume") {
            this.state = "running";
            return { ok: true, response: "" };
        }
        if (command === "shutdown") {
            return { ok: true, response: "" };
        }
        return { ok: false, response: `invalid command name "${command.split(/\s+/)[0]}"` };
    }

    async connect() {
        return await new Promise((resolve, reject) => {
            const socket = net.connect({ host: "127.0.0.1", port: this.port });
            socket.once("connect", () => resolve(socket));
            socket.once("error", reject);
        });
    }

    async stop() {
        for (const socket of this.sockets) socket.destroy();
        this.sockets.clear();
        if (!this.server) return;
        const server = this.server;
        this.server = null;
        await new Promise((resolve) => server.close(resolve));
    }
}

module.exports = { FakeOpenOcdServer, SUB };
