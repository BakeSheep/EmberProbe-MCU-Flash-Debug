"use strict";
const { str, int, bool, strings, object } = require("./common");

const DEBUG_TOOLS = [
    {
        name: "debug_inspect",
        title: "Inspect debug target",
        toolset: "debug",
        description:
            "Inspect paused target: snapshot, threads, stack, scopes, variables, or breakpoints (string handles).",
        methods: ["debug.snapshot", "debug.inspect", "debug.breakpoints.list"],
        inputSchema: object({
            action: str("", {
                enum: ["snapshot", "threads", "stack", "scopes", "variables", "breakpoints"],
                default: "snapshot"
            }),
            threadId: int("snapshot|stack", 1),
            frames: int("snapshot", 1, 100),
            frame: str("scopes", { minLength: 1, maxLength: 64 }),
            reference: str("variables", { minLength: 1, maxLength: 64 }),
            start: int("stack|variables", 0, 100000),
            count: int("snap|stack|vars", 1, 100),
            filter: str("variables", { enum: ["named", "indexed"] })
        }),
        resolveMethod: (args) => {
            const action = args?.action || "snapshot";
            if (action === "snapshot") return "debug.snapshot";
            if (action === "breakpoints") return "debug.breakpoints.list";
            return "debug.inspect";
        },
        request: (args) => {
            const action = args.action || "snapshot";
            const disallow = (keys) => {
                const bad = keys.filter((key) => args[key] !== undefined);
                if (bad.length) {
                    throw Object.assign(
                        new Error(`debug_inspect(action='${action}') does not accept: ${bad.join(", ")}`),
                        { code: "INVALID_PARAMS" }
                    );
                }
            };
            if (action === "breakpoints") {
                disallow(["threadId", "frames", "frame", "reference", "start", "count", "filter"]);
                return { method: "debug.breakpoints.list", params: {} };
            }
            if (action === "snapshot") {
                disallow(["frame", "reference", "start", "filter"]);
                const params = {};
                if (args.threadId !== undefined) params.threadId = args.threadId;
                if (args.frames !== undefined) params.frames = args.frames;
                if (args.count !== undefined) params.count = args.count;
                return { method: "debug.snapshot", params };
            }
            if (action === "threads")
                disallow(["frames", "threadId", "frame", "reference", "start", "count", "filter"]);
            else if (action === "stack") disallow(["frames", "frame", "reference", "filter"]);
            else if (action === "scopes") disallow(["frames", "threadId", "reference", "start", "count", "filter"]);
            else if (action === "variables") disallow(["frames", "threadId", "frame"]);
            const { frames: _frames, ...rest } = args;
            return { method: "debug.inspect", params: { ...rest, action } };
        }
    },
    {
        name: "debug_evaluate",
        title: "Evaluate paths",
        toolset: "debug",
        description: "Evaluate 1..16 side-effect-free paths in paused native session.",
        methods: ["debug.evaluate"],
        inputSchema: {
            ...object({
                expressions: strings("", { minItems: 1, maxItems: 16 }),
                expression: str("", { minLength: 1, maxLength: 1024 }),
                frame: str("", { minLength: 1, maxLength: 64 })
            }),
            oneOf: [{ required: ["expression"] }, { required: ["expressions"] }]
        },
        resolveMethod: () => "debug.evaluate",
        request: (args) => ({ method: "debug.evaluate", params: args })
    },
    {
        name: "memory_read",
        title: "Read memory",
        toolset: "debug",
        description: "Read ≤4096 B across 1..16 Code/SRAM ranges (0x00000000-0x3FFFFFFF).",
        methods: ["memory.read"],
        inputSchema: {
            ...object({
                ranges: {
                    type: "array",
                    minItems: 1,
                    maxItems: 16,
                    items: object({ address: { type: ["string", "integer"] }, length: int("", 1, 4096) }, ["address"])
                },
                address: { type: ["string", "integer"] },
                length: int("", 1, 4096, { default: 64 })
            }),
            oneOf: [{ required: ["address"] }, { required: ["ranges"], not: { required: ["length"] } }]
        },
        resolveMethod: () => "memory.read",
        request: (args) => ({ method: "memory.read", params: args })
    },
    {
        name: "rtos_snapshot",
        title: "Snapshot RTOS",
        toolset: "debug",
        description: "Read FreeRTOS tasks, priorities and stack usage while paused.",
        methods: ["rtos.snapshot"],
        inputSchema: object({ task: str("", { maxLength: 128 }), includeStackUsage: bool() }),
        resolveMethod: () => "rtos.snapshot",
        request: (args) => ({
            method: "rtos.snapshot",
            params: { ...args, includeStackUsage: args.includeStackUsage !== false }
        })
    },
    {
        name: "debug_control",
        title: "Control debug",
        toolset: "debug",
        description: "Start/attach debugger or control execution; attach halts without reset/download.",
        methods: ["debug.start", "debug.control"],
        destructive: true,
        hardware: true,
        inputSchema: object(
            {
                action: str("", {
                    enum: ["start", "attach", "pause", "continue", "stepOver", "stepIn", "stepOut", "restart", "stop"]
                }),
                threadId: int("", 1)
            },
            ["action"]
        ),
        resolveMethod: (args) =>
            args?.action === "start" || args?.action === "attach" ? "debug.start" : "debug.control",
        request: (args) => {
            if (args.action === "start") return { method: "debug.start", params: {} };
            if (args.action === "attach") return { method: "debug.start", params: { attach: true } };
            return {
                method: "debug.control",
                params: { action: args.action, ...(args.threadId !== undefined ? { threadId: args.threadId } : {}) }
            };
        }
    },
    {
        name: "debug_breakpoints",
        title: "Update breakpoints",
        toolset: "debug",
        description: "Add, remove, enable or disable source, function, or hardware data breakpoints.",
        methods: ["debug.breakpoints.update"],
        mutates: true,
        inputSchema: object(
            {
                action: str("", { enum: ["add", "remove", "enable", "disable"] }),
                type: str("", { enum: ["source", "function", "data"] }),
                file: str(),
                line: int("", 1, 10000000),
                column: int("", 1, 100000),
                function: str(),
                condition: str(),
                hitCondition: str(),
                logMessage: str(),
                variable: str(),
                access: str("", { enum: ["write", "read", "readWrite"] }),
                id: str()
            },
            ["action", "type"]
        ),
        resolveMethod: () => "debug.breakpoints.update",
        request: (args) => ({ method: "debug.breakpoints.update", params: args })
    }
];

module.exports = { DEBUG_TOOLS };
