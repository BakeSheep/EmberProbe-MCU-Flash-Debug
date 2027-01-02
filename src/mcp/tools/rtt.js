"use strict";
const { MAX_SERVER_COMMANDS: MAX_RTT_CHANNELS } = require("../../rttControl");
const { str, int, bool, object, confirmation } = require("./common");

const RTT_TOOLS = [
    {
        name: "rtt_read",
        title: "Read RTT",
        toolset: "core",
        description:
            "Read RTT via generation and nextCursor (pass as cursor) while more; for replies use rtt_write.beforeCursor + generation.",
        methods: ["rtt.read"],
        cancellable: (args) => (args?.waitMs ?? 0) > 0,
        inputSchema: object({
            channels: {
                type: "array",
                minItems: 1,
                maxItems: 8,
                items: object({ channel: int("", 0, 255), generation: int("", 0), cursor: int("", 0) }, ["channel"])
            },
            channel: int("", 0, 255),
            generation: int("", 0),
            cursor: int("", 0),
            from: str("start|latest", { enum: ["start", "latest"] }),
            maxBytes: int("", 1, 65536),
            encoding: str("", { enum: ["utf8", "base64"], default: "utf8" }),
            waitMs: int("", 0, 10000),
            minBytes: int("", 1, 65536)
        }),
        resolveMethod: () => "rtt.read",
        request: (args) => {
            if (
                args.channels !== undefined &&
                (args.channel !== undefined || args.generation !== undefined || args.cursor !== undefined)
            ) {
                throw Object.assign(new Error("rtt_read cannot combine channels with channel, generation, or cursor"), {
                    code: "INVALID_PARAMS"
                });
            }
            if (args.maxBytes !== undefined && args.minBytes !== undefined && args.minBytes > args.maxBytes) {
                throw Object.assign(new Error("minBytes must not exceed maxBytes"), { code: "INVALID_PARAMS" });
            }
            const cap = Math.floor((args.encoding === "base64" ? 28672 : 6400) / (args.channels?.length || 1));
            const maxBytes = Math.min(args.maxBytes ?? 16384, cap);
            const params = {
                ...args,
                maxBytes,
                ...(args.minBytes !== undefined ? { minBytes: Math.min(args.minBytes, maxBytes) } : {})
            };
            return {
                method: "rtt.read",
                params,
                ...(args.waitMs ? { timeoutMs: Math.max(20000, args.waitMs + 15000) } : {})
            };
        }
    },
    {
        name: "rtt_control",
        title: "Control RTT",
        toolset: "core",
        description: "Start/stop RTT, configure up channels/timestamps, or start/stop Agent recording.",
        methods: ["rtt.start", "rtt.stop", "rtt.configure", "rtt.record"],
        mutates: true,
        hardware: true,
        inputSchema: object(
            {
                action: str("", { enum: ["start", "stop", "configure", "record_start", "record_stop"] }),
                channels: {
                    type: "array",
                    description: "configure: up channels",
                    items: { type: "integer", minimum: 0, maximum: 255 },
                    minItems: 1,
                    maxItems: MAX_RTT_CHANNELS,
                    uniqueItems: true
                },
                timestamps: bool("configure"),
                outputDirectory: str("record_start", { minLength: 1, maxLength: 512 }),
                raw: bool("record_start: .bin vs .log")
            },
            ["action"]
        ),
        resolveMethod: (args) => {
            if (args?.action === "record_start" || args?.action === "record_stop") return "rtt.record";
            return `rtt.${args?.action || "start"}`;
        },
        request: (args) => {
            if (args.action === "start" || args.action === "stop") {
                if (
                    args.channels !== undefined ||
                    args.timestamps !== undefined ||
                    args.outputDirectory !== undefined ||
                    args.raw !== undefined
                ) {
                    throw Object.assign(new Error(`rtt_control(${args.action}) takes no extra arguments`), {
                        code: "INVALID_PARAMS"
                    });
                }
                return { method: `rtt.${args.action}`, params: {} };
            }
            if (args.action === "configure") {
                if (args.outputDirectory !== undefined || args.raw !== undefined) {
                    throw Object.assign(new Error("rtt_control(configure) accepts only channels or timestamps"), {
                        code: "INVALID_PARAMS"
                    });
                }
                const params = {};
                if (args.channels !== undefined) params.channels = args.channels;
                if (args.timestamps !== undefined) params.timestamps = args.timestamps;
                if (!Object.keys(params).length) {
                    throw Object.assign(new Error("rtt_control(configure) requires channels or timestamps"), {
                        code: "INVALID_PARAMS"
                    });
                }
                return { method: "rtt.configure", params };
            }
            if (args.action === "record_start") {
                if (args.channels !== undefined || args.timestamps !== undefined) {
                    throw Object.assign(new Error("rtt_control(record_start) accepts only outputDirectory and raw"), {
                        code: "INVALID_PARAMS"
                    });
                }
                if (!args.outputDirectory) {
                    throw Object.assign(new Error("rtt_control(record_start) requires outputDirectory"), {
                        code: "INVALID_PARAMS"
                    });
                }
                return {
                    method: "rtt.record",
                    params: {
                        action: "start",
                        outputDirectory: args.outputDirectory,
                        ...(args.raw !== undefined ? { raw: args.raw } : {})
                    }
                };
            }
            if (
                args.channels !== undefined ||
                args.timestamps !== undefined ||
                args.outputDirectory !== undefined ||
                args.raw !== undefined
            ) {
                throw Object.assign(new Error("rtt_control(record_stop) takes no extra arguments"), {
                    code: "INVALID_PARAMS"
                });
            }
            return { method: "rtt.record", params: { action: "stop" } };
        }
    },
    {
        name: "rtt_write",
        title: "Write RTT input",
        toolset: "core",
        description:
            "Send text or base64 bytes to running RTT down buffer; returns beforeCursor/afterCursor and generation.",
        methods: ["rtt.write"],
        confirm: true,
        destructive: true,
        hardware: true,
        inputSchema: object({
            channel: int("", 0, 255),
            text: str("", { maxLength: 1024 }),
            lineEnding: str("", { enum: ["configured", "lf", "crlf", "cr", "none"] }),
            dataBase64: str("", { maxLength: 1368 }),
            ...confirmation
        }),
        resolveMethod: () => "rtt.write",
        request: ({ channel, text, lineEnding, dataBase64 }) => ({
            method: "rtt.write",
            params: Object.fromEntries(
                Object.entries({ channel, text, lineEnding, dataBase64 }).filter(([, value]) => value !== undefined)
            )
        })
    }
];

module.exports = { RTT_TOOLS };
