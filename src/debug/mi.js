"use strict";

// C-string decoding adapted from Cortex-Debug backend/mi_parse.ts.
// Copyright 2017-2023 Marcel Ball. MIT; see THIRD_PARTY_NOTICES.md.
const { EventEmitter } = require("events");
const { spawn } = require("child_process");
const { decodeLine, createLineDecoder } = require("../toolOutput");

function quote(value) {
    return JSON.stringify(String(value));
}

// MI2 emits sibling tuples for locations in insert results, notifications and
// breakpoint tables. Give consumers the same locations array as nested MI output.
function appendBreakpointLocation(parent, location) {
    if (parent?.addr !== "<MULTIPLE>") return false;
    const match = typeof location?.number === "string" && /^(\d+)\.\d+$/.exec(location.number);
    if (!match || match[1] !== parent.number) return false;
    if (!Array.isArray(parent.locations)) parent.locations = [];
    parent.locations.push(location);
    return true;
}

function normalizeBreakpointTable(table) {
    if (!Array.isArray(table?.body)) return;
    let parent;
    table.body = table.body.filter((entry) => {
        const bkpt = entry.bkpt || entry;
        if (appendBreakpointLocation(parent, bkpt)) return false;
        parent = bkpt;
        return true;
    });
}

function parseRecord(line) {
    line = line.trimEnd();
    const match = /^(\d*)([\^*+=~@&])(.*)$/.exec(line);
    if (!match) return null;
    let input = match[3];
    let offset = 0;
    function string() {
        offset++;
        const bytes = [];
        while (offset < input.length) {
            let char = input[offset++];
            if (char === '"') return decodeLine(Buffer.concat(bytes));
            if (char === "\\") {
                char = input[offset++];
                const octal = /^[0-7]{1,3}/.exec(input.slice(offset - 1));
                if (octal) {
                    bytes.push(Buffer.from([parseInt(octal[0], 8)]));
                    offset += octal[0].length - 1;
                    continue;
                }
                char = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v" }[char] || char;
            }
            if (char === undefined) break;
            const code = char.charCodeAt(0);
            if (code >= 0xd800 && code <= 0xdbff && offset < input.length) char += input[offset++];
            bytes.push(Buffer.from(char));
        }
        throw new Error("Unterminated MI string");
    }
    function value(depth = 0) {
        if (depth > 64) throw new Error("MI nesting limit exceeded");
        if (input[offset] === '"') return string();
        const opening = input[offset++];
        if (opening !== "{" && opening !== "[") throw new Error("Invalid MI value");
        const closing = opening === "{" ? "}" : "]";
        const values = [];
        const fields = Object.create(null);
        let keyed = opening === "{";
        while (input[offset] !== closing) {
            const key = /^([\w-]+)=/.exec(input.slice(offset));
            if (key) {
                offset += key[0].length;
                const child = value(depth + 1);
                if (opening === "[") values.push({ [key[1]]: child });
                else fields[key[1]] = child;
                keyed = opening === "{";
            } else values.push(value(depth + 1));
            if (input[offset] === closing) break;
            if (input[offset++] !== ",") throw new Error("Invalid MI separator");
        }
        offset++;
        return keyed ? fields : values;
    }
    const record = { token: Number(match[1]), kind: match[2], class: "", data: Object.create(null), text: "" };
    if ("~@&".includes(record.kind)) record.text = string();
    else {
        const name = /^[\w-]+/.exec(input);
        if (!name) throw new Error("Invalid MI record");
        record.class = name[0];
        offset = name[0].length;
        while (offset < input.length) {
            // target-download reports an unnamed tuple: +download,{section=...}.
            if (record.kind === "+" && record.class === "download" && input.slice(offset, offset + 2) === ",{") {
                offset++;
                Object.assign(record.data, value());
                continue;
            }
            if (
                input.slice(offset, offset + 2) === ",{" &&
                record.data.bkpt?.addr === "<MULTIPLE>" &&
                ((record.kind === "^" && record.class === "done") ||
                    (record.kind === "=" && ["breakpoint-created", "breakpoint-modified"].includes(record.class)))
            ) {
                offset++;
                if (!appendBreakpointLocation(record.data.bkpt, value())) throw new Error("Invalid MI location");
                continue;
            }
            const field = /^,([\w-]+)=/.exec(input.slice(offset));
            if (!field) throw new Error("Invalid MI result");
            offset += field[0].length;
            record.data[field[1]] = value();
        }
    }
    if (offset !== input.length) throw new Error("Trailing MI data");
    normalizeBreakpointTable(record.data.BreakpointTable);
    return record;
}

class MiClient extends EventEmitter {
    constructor(options = {}) {
        super();
        this.spawn = options.spawn || spawn;
        this.timeoutMs = options.timeoutMs || 15000;
        this.pending = new Map();
        this.token = 0;
        this.buffer = "";
        this.closed = false;
        this.process = null;
        this.exited = false;
        this.killGraceMs = options.killGraceMs ?? 500;
    }
    start(executable, cwd) {
        this.process = this.spawn(executable, ["--interpreter=mi2", "--quiet", "--nx"], {
            cwd,
            windowsHide: true,
            shell: false,
            stdio: ["pipe", "pipe", "pipe"]
        });
        // Whole lines, so a multi-byte character is never split, decoded from the system code page where GDB
        // quotes a Windows message; feed() still enforces the output limit.
        const stdout = createLineDecoder((line) => this.feed(line + "\n"), { maxPending: Infinity });
        const stderr = createLineDecoder((line) => this.emit("output", line + "\n"));
        this.process.stdout.on("data", (chunk) => {
            stdout.write(chunk);
            if (stdout.length > 8 * 1024 * 1024) this.fail(new Error("GDB output limit exceeded"));
        });
        this.process.stdout.on("end", () => stdout.end());
        this.process.stderr.on("data", (chunk) => stderr.write(chunk));
        this.process.stderr.on("end", () => stderr.end());
        this.process.stdin.on("error", (error) => this.fail(error));
        this.process.on("error", (error) => this.fail(error));
        this.process.on("exit", () => {
            clearTimeout(this.killTimer);
            this.exited = true;
            this.fail(new Error("GDB exited"));
        });
    }
    feed(chunk) {
        this.buffer += chunk;
        if (this.buffer.length > 8 * 1024 * 1024) return this.fail(new Error("GDB output limit exceeded"));
        let index;
        while ((index = this.buffer.indexOf("\n")) !== -1) {
            const line = this.buffer.slice(0, index).replace(/\r$/, "");
            this.buffer = this.buffer.slice(index + 1);
            try {
                const record = parseRecord(line);
                if (!record) continue;
                if (record.kind === "^") {
                    const pending = this.pending.get(record.token);
                    if (!pending) continue;
                    clearTimeout(pending.timer);
                    this.pending.delete(record.token);
                    if (record.class === "error") pending.reject(new Error(record.data.msg || "GDB command failed"));
                    else pending.resolve(record.data);
                } else if ("~@&".includes(record.kind)) this.emit("output", record.text, record.kind);
                else this.emit("record", record);
            } catch (error) {
                // Stray non-tokenized stdout lines (e.g. Python pretty-printer print()) must not kill GDB.
                if (!/^\d+\^/.test(line)) {
                    this.emit("output", line + "\n", "~");
                    continue;
                }
                error.message += ` (GDB/MI record: ${line.slice(0, 300)})`;
                this.fail(error);
            }
        }
    }
    command(command, timeoutMs = this.timeoutMs) {
        if (this.closed || !this.process) return Promise.reject(new Error("GDB is not running"));
        if (/[\r\n]/.test(command)) return Promise.reject(new Error("Invalid MI command"));
        return new Promise((resolve, reject) => {
            const token = ++this.token;
            const timer = setTimeout(() => {
                this.fail(new Error(`GDB command timed out: ${command.split(" ")[0]}`));
            }, timeoutMs);
            this.pending.set(token, { resolve, reject, timer });
            this.process.stdin.write(`${token}${command}\n`, (error) => {
                if (error) this.fail(error);
            });
        });
    }
    fail(error) {
        if (this.closed) return;
        this.closed = true;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
        const child = this.process;
        if (child && !this.exited && child.exitCode == null) {
            try {
                child.kill();
            } catch {
                /* Exit confirmation remains authoritative. */
            }
            this.killTimer = setTimeout(() => {
                if (!this.exited && child === this.process && child.exitCode == null) {
                    try {
                        child.kill("SIGKILL");
                    } catch {
                        /* Retain the process for exit confirmation/retry. */
                    }
                }
            }, this.killGraceMs);
            this.killTimer.unref?.();
        }
        this.emit("closed", error);
    }
    async stop() {
        if (this.closed) {
            if (this.process && !this.exited && this.process.exitCode == null) {
                try {
                    this.process.kill("SIGKILL");
                } catch {
                    /* Retain the process for another exit check. */
                }
            }
            return;
        }
        try {
            await this.command("-gdb-exit", 2000);
        } catch {
            /* Escalate to process termination below. */
        }
        this.fail(new Error("Debug session ended"));
    }
    waitForExit(timeoutMs = 2000) {
        if (!this.process || !this.process.pid || this.exited || this.process.exitCode !== null)
            return Promise.resolve(true);
        return new Promise((resolve) => {
            const finish = (confirmed) => {
                clearTimeout(timer);
                this.process.removeListener("exit", onExit);
                resolve(confirmed);
            };
            const onExit = () => finish(true);
            const timer = setTimeout(() => finish(false), timeoutMs);
            this.process.once("exit", onExit);
        });
    }
}

module.exports = { MiClient, parseRecord, quote };
