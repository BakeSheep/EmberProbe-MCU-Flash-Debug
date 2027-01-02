"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { MIN_FREQUENCY_HZ, XRDAP_MAX_FREQUENCY_HZ } = require("../../samplingFrequency");
const {
    str,
    int,
    bool,
    panelId,
    strings,
    object,
    confirmation,
    variables,
    toSpecs,
    timestamp,
    MAX_SAMPLE_MS,
    INLINE_CSV_MAX,
    sampleTooLong,
    csvOutputPath
} = require("./common");

function csvResult(value, args = {}, context) {
    if (!value || typeof value !== "object" || typeof value.csv !== "string") return value;
    const { csv, ...metadata } = value;
    const bytes = Buffer.byteLength(csv, "utf8");
    if (args.outputPath !== undefined) {
        const output = csvOutputPath(context, args.outputPath);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        // Older hosts return a CSV string. Publish atomically without following a final symlink.
        const part = output + "." + crypto.randomUUID() + ".part";
        try {
            fs.writeFileSync(part, csv, { flag: "wx", mode: 0o600 });
            csvOutputPath(context, args.outputPath);
            fs.renameSync(part, output);
        } finally {
            fs.rmSync(part, { force: true });
        }
        return { ...metadata, output, bytes };
    }
    if (bytes <= INLINE_CSV_MAX) return value;
    return {
        ...metadata,
        csvOmitted: true,
        bytes,
        nextStep:
            "The CSV is too large to return inline. Call chart_export_csv again with outputPath (a workspace-relative file), or narrow variables or the time range."
    };
}

const VARIABLE_TOOLS = [
    {
        name: "variables_list",
        title: "Search symbols or layout",
        toolset: "core",
        description: "Search ELF symbols or page DWARF members of symbol.",
        methods: ["variables.list", "variables.describe"],
        inputSchema: object({
            symbol: str("layout only", { minLength: 1, maxLength: 512 }),
            userOnly: bool("search"),
            query: str("search", { maxLength: 256 }),
            start: int("", 0, 10000000),
            count: int("", 1, 200)
        }),
        resolveMethod: (args) => (args?.symbol ? "variables.describe" : "variables.list"),
        request: (args) => {
            if (args.symbol) {
                if (args.query !== undefined || args.userOnly !== undefined) {
                    throw Object.assign(new Error("variables_list(symbol) cannot be combined with query or userOnly"), {
                        code: "INVALID_PARAMS"
                    });
                }
                return {
                    method: "variables.describe",
                    params: {
                        name: args.symbol,
                        ...(args.start !== undefined ? { start: args.start } : {}),
                        ...(args.count !== undefined ? { count: args.count } : {})
                    }
                };
            }
            const { symbol: _symbol, ...rest } = args;
            return { method: "variables.list", params: rest };
        }
    },
    {
        name: "variables_read",
        title: "Read or sample variables",
        toolset: "core",
        description: "Read or sample (count>=2). Large batches use rows.",
        methods: ["variables.read", "variables.sample"],
        hardware: true,
        cancellable: (args) => (args?.count ?? 1) >= 2,
        inputSchema: object(
            {
                variables,
                count: int(">=2 samples", 1, 1000),
                intervalMs: int("count>=2", 5, 60000),
                summaryOnly: bool("count>=2")
            },
            ["variables"]
        ),
        resolveMethod: (args) => ((args?.count ?? 1) >= 2 ? "variables.sample" : "variables.read"),
        request: (args) => {
            const count = args.count ?? 1;
            if (count >= 2) {
                const intervalMs = args.intervalMs ?? 200;
                if (count * intervalMs > MAX_SAMPLE_MS) throw sampleTooLong(count, intervalMs);
                return {
                    method: "variables.sample",
                    params: {
                        variables: toSpecs(args.variables),
                        count,
                        compact: true,
                        intervalMs,
                        ...(args.summaryOnly ? { summaryOnly: true } : {})
                    },
                    timeoutMs: Math.min(2147483647, count * intervalMs + 30000)
                };
            }
            if (args.intervalMs !== undefined || args.summaryOnly !== undefined) {
                throw Object.assign(new Error("intervalMs and summaryOnly apply only when count >= 2"), {
                    code: "INVALID_PARAMS"
                });
            }
            return { method: "variables.read", params: { variables: toSpecs(args.variables) } };
        }
    },
    {
        name: "variables_write",
        title: "Write variables",
        toolset: "core",
        description: "Write scalar RAM variables/paths with readback (64-bit ints as strings).",
        methods: ["variables.write"],
        confirm: true,
        destructive: true,
        hardware: true,
        inputSchema: object(
            {
                values: {
                    type: "array",
                    minItems: 1,
                    maxItems: 64,
                    items: object({ name: str(), value: { type: ["string", "number", "boolean"] } }, ["name", "value"])
                },
                ...confirmation
            },
            ["values"]
        ),
        resolveMethod: () => "variables.write",
        request: (args) => ({ method: "variables.write", params: { values: args.values } })
    },
    {
        name: "watch_update",
        title: "Update watch list",
        toolset: "core",
        description: "Edit sidebar and chart watches.",
        methods: ["watch.add", "watch.remove"],
        mutates: true,
        inputSchema: object(
            {
                action: str("", { enum: ["add", "remove"] }),
                variables: strings("", { minItems: 1, maxItems: 64 }),
                types: { type: "object", additionalProperties: { type: "string" } },
                destination: str("", { enum: ["sidebar", "chart", "both"], default: "sidebar" }),
                panelId
            },
            ["action", "variables"]
        ),
        resolveMethod: (args) => (args?.action === "remove" ? "watch.remove" : "watch.add"),
        request: (args) => {
            const { action, types, ...rest } = args;
            if (action === "remove") {
                return { method: "watch.remove", params: { ...rest, destination: rest.destination || "sidebar" } };
            }
            return {
                method: "watch.add",
                params: { ...rest, types: types || {}, destination: rest.destination || "sidebar" }
            };
        }
    },
    {
        name: "sampling_control",
        title: "Control live sampling",
        toolset: "core",
        description:
            "Start, stop or configure persistent live sampling (rate, unlimited, pointerExpandedOnly, SWD clock).",
        methods: ["sampling.start", "sampling.stop", "sampling.configure"],
        mutates: true,
        hardware: true,
        inputSchema: object(
            {
                action: str("", { enum: ["start", "stop", "configure"] }),
                intervalMs: {
                    type: "number",
                    description: "start",
                    minimum: 1000 / XRDAP_MAX_FREQUENCY_HZ,
                    maximum: 10000
                },
                frequencyHz: {
                    type: "number",
                    description: "configure",
                    minimum: MIN_FREQUENCY_HZ,
                    maximum: XRDAP_MAX_FREQUENCY_HZ
                },
                unlimited: bool("configure"),
                pointerExpandedOnly: bool("configure"),
                clock: {
                    ...object({ adaptive: bool(), speedKhz: int("", 1000, 50000, { multipleOf: 1000 }) }, ["adaptive"]),
                    description: "configure"
                }
            },
            ["action"]
        ),
        resolveMethod: (args) => `sampling.${args?.action || "status"}`,
        request: (args) => {
            if (args.action === "configure") {
                if (args.intervalMs !== undefined) {
                    throw Object.assign(new Error("sampling_control(configure) uses frequencyHz, not intervalMs"), {
                        code: "INVALID_PARAMS"
                    });
                }
                const { action: _action, ...params } = args;
                if (!Object.keys(params).length) {
                    throw Object.assign(new Error("Provide at least one sampling setting to configure"), {
                        code: "INVALID_PARAMS"
                    });
                }
                return { method: "sampling.configure", params };
            }
            if (args.action === "start") {
                if (
                    args.frequencyHz !== undefined ||
                    args.unlimited !== undefined ||
                    args.pointerExpandedOnly !== undefined ||
                    args.clock !== undefined
                ) {
                    throw Object.assign(
                        new Error(
                            "sampling_control(start) accepts only intervalMs; use action='configure' for frequencyHz, unlimited, pointerExpandedOnly, or clock"
                        ),
                        { code: "INVALID_PARAMS" }
                    );
                }
                return {
                    method: "sampling.start",
                    params: args.intervalMs !== undefined ? { intervalMs: args.intervalMs } : {}
                };
            }
            return {
                method: `sampling.${args.action}`,
                params: {}
            };
        }
    },
    {
        name: "chart_history_query",
        title: "Query chart history or FFT",
        toolset: "core",
        description:
            "Read archived chart data (no probe): raw, summary, or fft (1..8 series). Continue with cursor (+ panelId, or omit for background).",
        methods: ["chart.history.query", "chart.fft"],
        cancellable: true,
        inputSchema: {
            ...object({
                mode: str("", { enum: ["raw", "summary", "fft"], default: "raw" }),
                panelId,
                variables: strings("1..8 for fft", { minItems: 1, maxItems: 16, uniqueItems: true }),
                lastSeconds: { type: "number", exclusiveMinimum: 0 },
                from: { type: ["number", "string"] },
                to: { type: ["number", "string"] },
                maxPoints: int("raw", 1, 1000, { default: 200 }),
                cursor: str("raw", { minLength: 1 }),
                removeDc: bool("fft"),
                window: str("fft"),
                fftSize: { type: ["integer", "string"], description: "fft" }
            }),
            oneOf: [{ required: ["variables"] }, { required: ["cursor"] }],
            if: { required: ["mode"], properties: { mode: { const: "fft" } } },
            then: { required: ["variables"], properties: { variables: { maxItems: 8 } } }
        },
        resolveMethod: (args) => (args?.mode === "fft" ? "chart.fft" : "chart.history.query"),
        request: (args) => {
            const { mode = "raw", ...rest } = args;
            if (mode === "fft") {
                if (args.maxPoints !== undefined) {
                    throw Object.assign(new Error("maxPoints does not apply to chart_history_query(mode='fft')"), {
                        code: "INVALID_PARAMS"
                    });
                }
                const to = timestamp(args.to, "to");
                let from = timestamp(args.from, "from");
                if (args.lastSeconds !== undefined) {
                    if (from !== undefined)
                        throw Object.assign(new Error("lastSeconds cannot be combined with from"), {
                            code: "INVALID_CSV_RANGE"
                        });
                    if (to !== undefined) from = to - args.lastSeconds * 1000;
                } else if (from === undefined) {
                    throw Object.assign(new Error("FFT mode requires from/to or lastSeconds"), {
                        code: "INVALID_PARAMS"
                    });
                }
                return {
                    method: "chart.fft",
                    params: {
                        ...(args.panelId !== undefined ? { panelId: args.panelId } : {}),
                        variables: args.variables,
                        ...(from !== undefined ? { from } : {}),
                        ...(to !== undefined ? { to } : {}),
                        ...(from === undefined && args.lastSeconds !== undefined
                            ? { lastSeconds: args.lastSeconds }
                            : {}),
                        ...(args.removeDc !== undefined ? { removeDc: args.removeDc } : {}),
                        ...(args.window !== undefined ? { window: args.window } : {}),
                        ...(args.fftSize !== undefined ? { fftSize: args.fftSize } : {})
                    }
                };
            }
            if (args.removeDc !== undefined || args.window !== undefined || args.fftSize !== undefined) {
                throw Object.assign(new Error("removeDc/window/fftSize apply only to mode='fft'"), {
                    code: "INVALID_PARAMS"
                });
            }
            return {
                method: "chart.history.query",
                params: {
                    ...rest,
                    ...(mode === "summary"
                        ? { summaryOnly: true }
                        : args.mode === "raw" && args.cursor
                          ? { summaryOnly: false }
                          : {})
                }
            };
        }
    },
    {
        name: "chart_export_csv",
        title: "Export chart CSV",
        toolset: "core",
        description: "Export UTC CSV to workspace outputPath or inline (≤32 KiB).",
        methods: ["variables.exportCsv"],
        mutates: true,
        inputSchema: object({
            variables: strings(),
            lastSeconds: { type: "number", exclusiveMinimum: 0 },
            from: { type: ["string", "number"] },
            to: { type: ["string", "number"] },
            panelId,
            outputPath: str("", { minLength: 1 })
        }),
        resolveMethod: () => "variables.exportCsv",
        request: (args, context) => {
            if (args.outputPath !== undefined) csvOutputPath(context, args.outputPath);
            const to = timestamp(args.to, "to");
            let from = timestamp(args.from, "from");
            if (args.lastSeconds !== undefined) {
                if (from !== undefined)
                    throw Object.assign(new Error("lastSeconds cannot be combined with from"), {
                        code: "INVALID_CSV_RANGE"
                    });
                if (to !== undefined) from = to - args.lastSeconds * 1000;
            }
            /** @type {Record<string, any>} */
            const params = {
                variables: args.variables || [],
                ...(to !== undefined ? { to } : {}),
                ...(args.outputPath !== undefined ? { outputPath: args.outputPath } : { boundedInline: true })
            };
            if (from !== undefined) params.from = from;
            else if (args.lastSeconds !== undefined) params.lastSeconds = args.lastSeconds;
            if (args.panelId !== undefined) params.panelId = args.panelId;
            return { method: "variables.exportCsv", params };
        },
        result: csvResult
    },
    {
        name: "chart_history_clear",
        title: "Clear chart history",
        toolset: "core",
        description: "Clear panelId history, or set background=true with no panel open.",
        methods: ["chart.history.clear"],
        destructive: true,
        inputSchema: {
            ...object({ panelId, background: { type: "boolean", const: true } }),
            oneOf: [{ required: ["panelId"] }, { required: ["background"] }]
        },
        resolveMethod: () => "chart.history.clear",
        request: (args) => ({ method: "chart.history.clear", params: args })
    }
];

module.exports = { VARIABLE_TOOLS, csvResult };
