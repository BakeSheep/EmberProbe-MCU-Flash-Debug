"use strict";
const { MAX_SERVER_COMMANDS: MAX_RTT_CHANNELS } = require("../../rttControl");
const { str, int, bool, object, confirmation } = require("./common");

const RTT_TOOLS = [
    {
        name: "rtt_read",
        title: "Read RTT",
        toolset: "core",
        description:
            "Read host RTT buffer via generation and nextCursor (default starts at 0; use from='latest' to jump to tail or wait for new bytes; read replies from rtt_write.beforeCursor with its generation; UTF-8 caps at 9600 B/call—loop while more=true). Optional waitMs (0..10000)/minBytes.",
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
            from: str("start (default) or latest (jump to tail / wait for new bytes)", { enum: ["start", "latest"] }),
            maxBytes: int("", 1, 65536),
            encoding: str("", { enum: ["utf8", "base64"], default: "utf8" }),
            waitMs: int("", 0, 10000),
            minBytes: int("", 1, 65536)
        }),
        resolveMethod: () => "rtt.read",
        request: (args) => ({
            method: "rtt.read",
            params: {
                ...args,
                maxBytes: Math.min(args.maxBytes ?? 16384, args.encoding === "base64" ? 40960 : 9600)
            },
            ...(args.waitMs ? { timeoutMs: Math.max(20000, args.waitMs + 15000) } : {})
        })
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
                    description: "configure only: up channels",
                    items: { type: "integer", minimum: 0, maximum: 255 },
                    minItems: 1,
                    maxItems: MAX_RTT_CHANNELS,
                    uniqueItems: true
                },
                timestamps: bool("configure only"),
                outputDirectory: str("record_start only", { minLength: 1, maxLength: 512 }),
                raw: bool("record_start only")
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
