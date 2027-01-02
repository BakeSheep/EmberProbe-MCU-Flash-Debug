"use strict";

const crypto = require("crypto");
const { utf8Boundary } = require("../rttBuffer");
const { CACHE_KEYS } = require("../cacheKeys");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { canExecuteOnVerifiedConnection } = require("../hardware/probeConnection");

const MAX_UTF8_BYTES = 4;
// The controller's per-write cap; the down buffer size usually bounds it further.
const MAX_INPUT_BYTES = 1024;
const MAX_WAIT_MS = 10000;
const MAX_WAITERS = 8;
const LINE_ENDINGS = Object.freeze({ lf: "\n", crlf: "\r\n", cr: "\r", none: "" });

// Decodes a read in a channel's non-UTF-8 encoding and returns the bytes it consumed. An incomplete multi-byte tail
// stays for the next read, as the UTF-8 path does; input that is simply invalid decodes with replacement characters.
function decodeRead(data, encoding) {
    const strict = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
    for (let held = 0; held < Math.min(MAX_UTF8_BYTES, data.length + 1); held++) {
        try {
            return { text: strict.decode(data.subarray(0, data.length - held)), bytes: data.length - held };
        } catch {
            /* Try again with one more byte held back. */
        }
    }
    // Earlier invalid bytes can fail strict.decode across the whole chunk; still hold back an incomplete tail.
    const lenient = new TextDecoder(encoding, { ignoreBOM: true });
    const full = lenient.decode(data);
    if (full.endsWith("\uFFFD")) {
        for (let held = 1; held < Math.min(MAX_UTF8_BYTES, data.length); held++) {
            const prefix = lenient.decode(data.subarray(0, data.length - held));
            if (prefix + "\uFFFD" === full && !prefix.endsWith("\uFFFD")) {
                return { text: prefix, bytes: data.length - held };
            }
        }
    }
    return { text: full, bytes: data.length };
}

function validate(params, keys) {
    if (
        !params ||
        typeof params !== "object" ||
        Array.isArray(params) ||
        Object.keys(params).some((key) => !keys.includes(key))
    )
        invalid("RTT parameters must be an object containing only supported keys");
}

function invalid(message) {
    throw Object.assign(new Error(message), { code: "INVALID_PARAMS" });
}

function entryByteCount(reply) {
    if (!reply || reply.error) return 0;
    return Math.max(0, (reply.nextCursor ?? 0) - (reply.cursor ?? 0));
}

function readSatisfied(result, minBytes) {
    if (Array.isArray(result?.channels)) {
        let total = 0;
        let okCount = 0;
        for (const item of result.channels) {
            if (item.error) continue;
            okCount++;
            if (item.reset === true || (item.droppedBytes || 0) > 0 || item.more === true) return true;
            total += entryByteCount(item);
        }
        if (result.channels.length > 0 && okCount === 0) return true;
        return total >= minBytes;
    }
    if (!result) return false;
    if (result.reset === true || (result.droppedBytes || 0) > 0 || result.more === true) return true;
    return entryByteCount(result) >= minBytes;
}

// Preserve only public write outcomes. Transport diagnostics can contain local ports and session internals.
function publicError(error) {
    if (!error) return null;
    const details = {};
    const source = error.details || {};
    for (const key of ["resultUnknown", "writeAcknowledged"])
        if (typeof source[key] === "boolean") details[key] = source[key];
    for (const key of ["attempted", "expectedFlags", "actualFlags", "channel", "maxBytes", "size"])
        if (Number.isSafeInteger(source[key]) && source[key] >= 0 && source[key] <= 0xffffffff)
            details[key] = source[key];
    if (typeof source.state === "string" && source.state) details.state = source.state;
    if (Array.isArray(source.candidates)) details.candidates = source.candidates.slice(0, 16);
    if (source.attempted === null) details.attempted = null;
    if (Array.isArray(source.completedChannels))
        details.completedChannels = source.completedChannels.filter(
            (index) => Number.isInteger(index) && index >= 0 && index <= 255
        );
    if (Array.isArray(source.completed))
        details.completed = source.completed
            .filter((channel) => Number.isInteger(channel?.index) && channel.index >= 0 && channel.index <= 255)
            .map((channel) => ({
                index: channel.index,
                ...(Number.isSafeInteger(channel.flags) && channel.flags >= 0 && channel.flags <= 0xffffffff
                    ? { flags: channel.flags }
                    : {}),
                ...(["skip", "trim", "block"].includes(channel.mode) ? { mode: channel.mode } : {})
            }));
    return { code: error.code, message: error.message, ...(Object.keys(details).length ? { details } : {}) };
}

// Agent-only projection and cursor handling. Status and reads never acquire a probe or start a session.
class RttAgentService {
    /** @param {any} host @param {{ clock?: any }} [options] */
    constructor(host, { clock } = {}) {
        this.host = host;
        this._clock = clock || null;
        this._waiters = new Map();
    }

    _getClock() {
        return this._clock || this.host._rtt?.clock || SYSTEM_CLOCK;
    }

    _bufferCursor(channel, encoding = "utf8") {
        const format = this.host._rtt.channelFormat?.(channel) ?? "text";
        if (encoding === "utf8" && format === "defmt") {
            const decoded = this.host._rtt._decodedBuffers?.get?.(channel)?.stats?.();
            if (decoded && Number.isSafeInteger(decoded.end)) {
                return {
                    generation: Number.isSafeInteger(decoded.generation) ? decoded.generation : null,
                    cursor: decoded.end
                };
            }
        }
        const buffers = this.host._rtt.status?.()?.buffers;
        const entry = Array.isArray(buffers) ? buffers.find((item) => item.channel === channel) : null;
        if (!entry) return { generation: null, cursor: null };
        const cursor = Number.isSafeInteger(entry.end)
            ? entry.end
            : Number.isSafeInteger(entry.receivedBytes)
              ? entry.receivedBytes
              : null;
        return {
            generation: Number.isSafeInteger(entry.generation) ? entry.generation : null,
            cursor
        };
    }

    _pinLatest(params, batch) {
        const encoding = params.encoding ?? "utf8";
        if (encoding !== "utf8" && encoding !== "base64") invalid("encoding must be utf8 or base64");
        const { from: _from, ...rest } = params;
        const pinChannel = (entry) => {
            if (entry.cursor !== undefined || entry.generation !== undefined) {
                invalid("from='latest' cannot be combined with cursor or generation");
            }
            const channel = entry.channel ?? 0;
            if (!Number.isSafeInteger(channel) || channel < 0 || channel > 255) {
                invalid("channel must be an integer from 0 to 255");
            }
            const current = this._bufferCursor(channel, encoding);
            if (current.generation !== null && current.cursor !== null) {
                return { ...entry, generation: current.generation, cursor: current.cursor };
            }
            try {
                const probed = this._readSync({ channel, from: "latest", encoding, maxBytes: 1 });
                return { ...entry, generation: probed.generation, cursor: probed.nextCursor };
            } catch (error) {
                if (!batch || error?.code === "INVALID_PARAMS") throw error;
                return entry;
            }
        };
        if (batch) {
            return {
                ...rest,
                channels: params.channels.map((entry) => {
                    validate(entry, ["channel", "generation", "cursor"]);
                    if (entry.channel === undefined) invalid("channel is required");
                    return pinChannel(entry);
                })
            };
        }
        return pinChannel(rest);
    }

    status(params = {}) {
        validate(params, []);
        const {
            state,
            source,
            reason,
            yieldedFor,
            retry,
            block,
            channels,
            firmwareChannels,
            missingChannels,
            buffers,
            configuredPollingIntervalMs,
            pollingIntervalMs,
            targetDroppedBytes,
            targetTelemetry,
            recovery,
            error
        } = this.host._rtt.status();
        return {
            state,
            source,
            reason,
            yieldedFor,
            retry,
            block,
            channels,
            firmwareChannels,
            missingChannels,
            buffers,
            configuredPollingIntervalMs,
            pollingIntervalMs,
            targetDroppedBytes,
            targetTelemetry,
            recovery,
            ...this.host._rttTerminals?.agentSettings?.(),
            ...(error ? { error: publicError(error) } : {})
        };
    }

    _readSync(params = {}) {
        if (params?.channels !== undefined) {
            const { channels, encoding, maxBytes = 16384 } = params;
            const limit = Math.min(maxBytes, Math.floor((encoding === "base64" ? 40000 : 8800) / channels.length));
            const failedIndices = [];
            const results = channels.map((c, index) => {
                validate(c, ["channel", "generation", "cursor"]);
                if (c.channel === undefined) invalid("channel is required");
                try {
                    return this._readSync({ ...c, encoding, maxBytes: limit });
                } catch (error) {
                    if (error.code === "INVALID_PARAMS") throw error;
                    failedIndices.push(index);
                    return {
                        channel: c.channel,
                        error: {
                            code: error.code || "RTT_READ_FAILED",
                            message: String(error.message || error)
                        }
                    };
                }
            });
            const failed = failedIndices.length;
            const succeeded = results.length - failed;
            return {
                status: failed ? (succeeded ? "partial" : "error") : "ok",
                succeeded,
                failed,
                ...(failed ? { failedIndices } : {}),
                channels: results
            };
        }
        for (const [key, min, max] of [
            ["channel", 0, 255],
            ["generation", 0, Number.MAX_SAFE_INTEGER],
            ["cursor", 0, Number.MAX_SAFE_INTEGER],
            ["maxBytes", 1, 65536]
        ]) {
            const value = params[key];
            if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max))
                invalid(`${key} must be an integer from ${min} to ${max}`);
        }
        const { channel = 0, generation, cursor, from, maxBytes = 16384, encoding = "utf8" } = params;
        if (encoding !== "utf8" && encoding !== "base64") invalid("encoding must be utf8 or base64");
        if (from !== undefined && from !== "start" && from !== "latest") invalid("from must be 'start' or 'latest'");
        if (from !== undefined && (cursor !== undefined || generation !== undefined))
            invalid("from cannot be combined with cursor or generation");
        if ((cursor !== undefined) !== (generation !== undefined))
            invalid("Pass both generation and cursor together (from a previous rtt_read or rtt_write)");
        // A UTF-8 read needs room for one whole character, or a small limit could never pass a multi-byte one.
        const limit = encoding === "utf8" ? Math.max(maxBytes, MAX_UTF8_BYTES) : maxBytes;
        const boundUtf8 = (data, reply) => {
            const fullEnd = utf8Boundary(data, data.length);
            let end = fullEnd;
            let truncated = false;
            if (maxBytes < MAX_UTF8_BYTES && end > maxBytes) {
                const tight = utf8Boundary(data, Math.min(data.length, maxBytes));
                if (tight > 0) {
                    end = tight;
                    truncated = true;
                }
            }
            return {
                end,
                more: reply.more === true || truncated
            };
        };
        const format = this.host._rtt.channelFormat?.(channel) ?? "text";
        if (encoding === "utf8" && format === "defmt" && typeof this.host._rtt.readDecoded === "function") {
            const { data, ...reply } = this.host._rtt.readDecoded(channel, {
                generation,
                cursor,
                ...(from ? { from } : {}),
                maxBytes: limit,
                encoding: "utf8"
            });
            const { end, more } = boundUtf8(data, reply);
            return {
                channel,
                ...reply,
                more,
                nextCursor: reply.cursor + end,
                text: data.subarray(0, end).toString("utf8"),
                format: "defmt"
            };
        }
        const textEncoding = this.host._rtt.channelEncoding(channel);
        const multibyte = encoding === "utf8" && textEncoding !== "utf-8";
        const { data, ...reply } = this.host._rtt.read(channel, {
            generation,
            cursor,
            ...(from ? { from } : {}),
            maxBytes: limit,
            encoding: multibyte ? "base64" : encoding
        });
        if (encoding === "base64") return { channel, ...reply, dataBase64: data.toString("base64") };
        if (multibyte) {
            const { text, bytes } = decodeRead(data, textEncoding);
            return { channel, ...reply, nextCursor: reply.cursor + bytes, text, textEncoding };
        }
        // RttBuffer handles limit truncation; also retain an incomplete sequence at the current buffer end. A held
        // tail leaves `more` as it was: more bytes must arrive first, so a caller looping on `more` would only spin.
        const { end, more } = boundUtf8(data, reply);
        return {
            channel,
            ...reply,
            more,
            nextCursor: reply.cursor + end,
            text: data.subarray(0, end).toString("utf8")
        };
    }

    read(params = {}, context = null) {
        const batch = params?.channels !== undefined;
        if (batch) {
            validate(params, ["channels", "from", "encoding", "maxBytes", "waitMs", "minBytes"]);
            const { channels, maxBytes = 16384 } = params;
            if (
                !Array.isArray(channels) ||
                !channels.length ||
                channels.length > 8 ||
                !Number.isSafeInteger(maxBytes) ||
                maxBytes < 1 ||
                maxBytes > 65536
            )
                invalid("Choose 1..8 channels and a valid byte limit");
        } else {
            validate(params, ["channel", "generation", "cursor", "from", "maxBytes", "encoding", "waitMs", "minBytes"]);
        }
        const from = params?.from;
        if (from !== undefined && from !== "start" && from !== "latest") invalid("from must be 'start' or 'latest'");
        const maxBytes = params?.maxBytes ?? 16384;
        const waitMs = params?.waitMs ?? 0;
        const minBytes = params?.minBytes ?? 1;
        if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS)
            invalid(`waitMs must be an integer from 0 to ${MAX_WAIT_MS}`);
        if (!Number.isSafeInteger(minBytes) || minBytes < 1 || minBytes > maxBytes)
            invalid(`minBytes must be an integer from 1 to ${maxBytes}`);

        const effectiveParams = from === "latest" ? this._pinLatest(params, batch) : params;
        const initial = this._readSync(effectiveParams);
        if (
            waitMs === 0 ||
            readSatisfied(initial, minBytes) ||
            (batch && initial.status === "error") ||
            context?.aborted
        ) {
            return initial;
        }
        const watchedChannels = batch
            ? new Set(effectiveParams.channels.map((entry) => entry.channel))
            : new Set([effectiveParams.channel ?? 0]);
        return this._waitForBytes(effectiveParams, initial, minBytes, waitMs, watchedChannels, context);
    }

    _waitForBytes(params, initial, minBytes, waitMs, watchedChannels, context) {
        if ([...watchedChannels].some((channel) => this._waiters.get(channel) >= MAX_WAITERS)) {
            return Promise.reject(
                Object.assign(new Error(`Too many concurrent rtt_read waiters (max ${MAX_WAITERS})`), {
                    code: "RTT_WAIT_LIMIT_EXCEEDED",
                    details: { maxWaiters: MAX_WAITERS }
                })
            );
        }
        const clock = this._getClock();
        const rtt = this.host._rtt;
        return new Promise((resolve, reject) => {
            let settled = false;
            let timer = null;
            let offData = null;
            let offStatus = null;
            let offAbort = null;
            for (const channel of watchedChannels) this._waiters.set(channel, (this._waiters.get(channel) || 0) + 1);

            const cleanup = () => {
                if (timer !== null) {
                    clock.cancel(timer);
                    timer = null;
                }
                offData?.();
                offData = null;
                offStatus?.();
                offStatus = null;
                offAbort?.();
                offAbort = null;
                for (const channel of watchedChannels) {
                    const left = this._waiters.get(channel) - 1;
                    if (left) this._waiters.set(channel, left);
                    else this._waiters.delete(channel);
                }
            };

            const finish = (value, error) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (error) reject(error);
                else resolve(value);
            };

            const check = (final) => {
                if (settled) return;
                let latest;
                try {
                    latest = this._readSync(params);
                } catch (error) {
                    if (error?.code === "RTT_NOT_RUNNING" || error?.code === "RTT_UNKNOWN_CHANNEL") {
                        finish({ ...initial, stopped: true });
                        return;
                    }
                    finish(null, error);
                    return;
                }
                if (final || readSatisfied(latest, minBytes)) {
                    const stopped =
                        Array.isArray(latest?.channels) &&
                        latest.status === "error" &&
                        rtt.status?.()?.state !== "running";
                    finish(stopped ? { ...latest, stopped: true } : latest);
                }
            };

            try {
                if (typeof rtt.subscribeData === "function") {
                    offData = rtt.subscribeData((channel) => {
                        if (watchedChannels.has(channel)) check(false);
                    });
                }
                if (typeof rtt.subscribeStatus === "function") {
                    offStatus = rtt.subscribeStatus((status) => {
                        if (status?.state !== "running") check(true);
                        else check(false);
                    });
                }
                if (typeof context?.onAbort === "function") {
                    offAbort = context.onAbort(() => check(true));
                }
                if (settled) {
                    offAbort?.();
                    return;
                }
                timer = clock.schedule(() => check(true), waitMs);
                // Re-check immediately in case bytes arrived or state changed before listeners registered.
                check(false);
            } catch (error) {
                finish(null, error);
            }
        });
    }

    // Sends text (plus a line ending) or exact bytes to a channel's down buffer. Without full access or a remembered
    // grant, the first call returns the plan and a confirmation ID; the repeat with that ID (after the user approved)
    // writes. The ID is bound to the bytes, the channel and the current attachment.
    async write(params = {}) {
        validate(params, ["channel", "text", "dataBase64", "lineEnding", "confirmationId", "remember"]);
        let plan;
        try {
            plan = this._writePlan(params);
        } catch (error) {
            if (error && typeof error === "object" && !error.stage) error.stage = "plan";
            throw error;
        }
        const authorization = this.host._rttInputAuthorization;
        if (params.confirmationId === undefined && params.remember === undefined) {
            const request = authorization.request(plan);
            if (request.confirmationRequired) return request;
        }
        if (params.remember !== undefined && typeof params.remember !== "boolean") invalid("remember must be boolean");
        if (params.confirmationId !== undefined && typeof params.confirmationId !== "string")
            invalid("confirmationId must be a string");
        let mode;
        try {
            mode = authorization.authorize(plan, params.confirmationId, params.remember === true);
        } catch (error) {
            if (error && typeof error === "object" && !error.stage) error.stage = "authorize";
            throw error;
        }
        const before = this._bufferCursor(plan.channel);
        let result;
        try {
            result = await this.host._rttTerminals.writeAgentInput(plan.channel, plan.bytes, {
                echo: plan.echo,
                ...(plan.identity.targetEpoch === undefined ? {} : { targetEpoch: plan.identity.targetEpoch })
            });
        } catch (error) {
            if (error && typeof error === "object" && !error.stage) error.stage = "execute";
            throw error;
        }
        if (mode === "workspace" && params.remember === true) await authorization.remember(plan);
        const after = this._bufferCursor(plan.channel);
        return {
            written: true,
            channel: plan.channel,
            bytes: result.bytes,
            generation: after.generation ?? before.generation,
            beforeCursor: before.cursor,
            afterCursor: after.cursor,
            authorization: { mode, ...(plan.trust ? authorization.status(plan.trust) : {}) }
        };
    }

    // permission: { action: "status" | "reset" } for the remembered RTT input grants.
    async permission(params = {}) {
        validate(params, ["action"]);
        const action = params.action ?? "status";
        if (action === "reset") return this.host._rttInputAuthorization.reset();
        if (action !== "status") invalid("action must be status or reset");
        return this.host._rttInputAuthorization.summary();
    }

    _writePlan(params) {
        const channel = params.channel ?? 0;
        if (!Number.isSafeInteger(channel) || channel < 0 || channel > 255)
            invalid("channel must be an integer from 0 to 255");
        const hasText = params.text !== undefined;
        if (hasText === (params.dataBase64 !== undefined)) invalid("Send either text or dataBase64");
        let bytes;
        let echo;
        let ending;
        if (hasText) {
            if (typeof params.text !== "string") invalid("text must be a string");
            ending =
                params.lineEnding === undefined || params.lineEnding === "configured"
                    ? this.host._rttTerminals.configuredLineEnding()
                    : LINE_ENDINGS[params.lineEnding];
            if (ending === undefined) invalid("lineEnding must be configured, lf, crlf, cr or none");
            bytes = Buffer.from(params.text + ending, "utf8");
            // Shown in the user's terminal: never pass control characters (escape sequences) through.
            echo = params.text.replace(/[\x00-\x1f\x7f-\x9f]/g, (char) =>
                char === "\t" ? char : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`
            );
        } else {
            if (params.lineEnding !== undefined) invalid("lineEnding applies to text only");
            if (
                typeof params.dataBase64 !== "string" ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(params.dataBase64)
            )
                invalid("dataBase64 must be valid base64");
            bytes = Buffer.from(params.dataBase64, "base64");
        }
        if (!bytes.length) invalid("RTT input is empty");
        if (bytes.length > MAX_INPUT_BYTES) invalid(`RTT input is limited to ${MAX_INPUT_BYTES} bytes`);
        const status = this.host._rtt.status();
        if (status.state !== "running")
            throw Object.assign(new Error(`RTT is ${status.state || "stopped"}`), {
                code: "RTT_NOT_RUNNING",
                details: { state: status.state }
            });
        const up = (status.channels?.up || []).find((entry) => entry.index === channel);
        if (!up)
            throw Object.assign(new Error(`RTT channel ${channel} is not available`), {
                code: "RTT_UNKNOWN_CHANNEL",
                details: { channel }
            });
        const downChannel = Number.isInteger(up.downChannel) ? up.downChannel : up.index;
        const downEntry = (status.channels?.down || []).find((entry) => entry.index === downChannel);
        const down = Number(downEntry?.size) || 0;
        if (!down)
            throw Object.assign(new Error(`RTT channel ${channel} has no down buffer`), {
                code: "RTT_INPUT_UNAVAILABLE",
                details: { channel }
            });
        const max = Math.min(down - 1, MAX_INPUT_BYTES);
        if (bytes.length > max)
            throw Object.assign(new Error(`RTT input of ${bytes.length} bytes exceeds ${max}`), {
                code: "RTT_WRITE_TOO_LARGE",
                details: { channel, bytes: bytes.length, maxBytes: max }
            });
        const generation = (status.buffers || []).find((entry) => entry.channel === channel)?.generation ?? null;
        const connection = this.host._rtt.inputConnectionIdentity?.() || null;
        const anonymous = connection?.anonymous === true;
        const verifiedConnection = connection ? canExecuteOnVerifiedConnection(connection) : !anonymous;
        const trust = this._trust(channel, connection);
        const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
        return {
            channel,
            bytes,
            echo,
            anonymous,
            verifiedConnection,
            trust,
            // A reattachment (new generation or control block) or other bytes need a new confirmation.
            identity: {
                trust,
                ...(connection ? { connection } : {}),
                channel,
                downChannel,
                generation,
                block: status.block?.address ?? null,
                ...(status.targetEpoch === undefined ? {} : { targetEpoch: status.targetEpoch }),
                sha256,
                length: bytes.length
            },
            // What the user approves: the exact input, and the firmware a remembered grant would cover.
            preview: {
                rttInput: {
                    channel,
                    downChannel,
                    bytes: bytes.length,
                    sha256,
                    ...(hasText ? { text: params.text, lineEnding: ending } : { dataBase64: params.dataBase64 })
                },
                ...(trust
                    ? {
                          elf: { path: trust.elfPath, sha256: trust.elfSha256 },
                          target: trust.target,
                          probe: trust.probe
                      }
                    : {})
            }
        };
    }

    // The firmware identity a remembered grant is bound to; null when the ELF digest is unknown or the endpoint is anonymous.
    _trust(channel, connection = this.host._rtt.inputConnectionIdentity?.() || null) {
        const native = this.host._rtt.nativeInputIdentity?.();
        if (native) return { channel, ...native };
        if (connection?.anonymous === true) return null;
        const state = this.host._context?.workspaceState;
        let sha256 = "";
        try {
            sha256 = String(this.host.readElfSymbols?.()?.elf?.sha256 || "");
        } catch {
            sha256 = "";
        }
        const elfPath = String(state?.get(CACHE_KEYS.elfPath) || "");
        if (!sha256 || !elfPath) return null;
        return {
            channel,
            ...(connection?.backend ? { backend: connection.backend } : {}),
            elfPath,
            elfSha256: sha256,
            probe: connection?.probe || String(state.get(CACHE_KEYS.debugger) || ""),
            ...(connection?.probeSerial ? { probeSerial: connection.probeSerial } : {}),
            ...(connection?.endpoint ? { endpoint: connection.endpoint } : {}),
            ...(connection?.deviceId ? { deviceId: connection.deviceId } : {}),
            target: connection?.target || String(state.get(CACHE_KEYS.mcuCore) || "")
        };
    }

    async start(params = {}) {
        validate(params, []);
        await this.host._rttTerminals.startAgentCommand();
        return this.status();
    }

    async stop(params = {}) {
        validate(params, []);
        await this.host._rttTerminals.stopCommand();
        return this.status();
    }

    async configure(params) {
        validate(params, ["channels", "timestamps"]);
        const { channels, timestamps } = params;
        if (timestamps !== undefined && typeof timestamps !== "boolean") invalid("timestamps must be a boolean");
        if (channels === undefined && timestamps === undefined) invalid("Provide channels or timestamps");
        if (channels !== undefined) await this.host._rttTerminals.setChannels(channels, "agent");
        if (timestamps !== undefined) await this.host._rttTerminals.setTimestamps(timestamps);
        return this.status();
    }

    async record(params) {
        validate(params, ["action", "outputDirectory", "raw"]);
        const { action, outputDirectory, raw } = params;
        if (action === "start") {
            if (
                typeof outputDirectory !== "string" ||
                !outputDirectory.trim() ||
                outputDirectory.length > 512 ||
                /[\u0000-\u001f]/.test(outputDirectory) ||
                (raw !== undefined && typeof raw !== "boolean")
            )
                invalid("Recording start requires outputDirectory and optionally boolean raw");
            this.host._rttTerminals.startAgentRecording(outputDirectory, raw);
        } else {
            if (action !== "stop" || outputDirectory !== undefined || raw !== undefined)
                invalid("Recording stop takes no additional arguments");
            await this.host._rttTerminals.stopRecording({ agentOnly: true });
        }
        return this.status();
    }
}

module.exports = { RttAgentService };
