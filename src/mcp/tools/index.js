"use strict";
// Modular MCP tool catalog (41 tools across 8 domains). Single source of truth for schemas,
// annotations, Bridge route validation, prompts, and diagnostics method-to-tool mapping.
const { READ_ONLY_METHODS, OBSERVATION_METHODS } = require("../../agent/client");
const { TOOLSETS } = require("./common");
const { WORKSPACE_TOOLS, WORKSPACE_STATUS_SECTIONS } = require("./workspace");
const { PROBE_TOOLS } = require("./probe");
const { FLASH_TOOLS } = require("./flash");
const { VARIABLE_TOOLS } = require("./variables");
const { RTT_TOOLS } = require("./rtt");
const { PERIPHERAL_TOOLS } = require("./peripherals");
const { DEBUG_TOOLS } = require("./debug");
const { CUBEMX_TOOLS } = require("./cubemx");

/**
 * @typedef {{ method: string, params?: Record<string, any>, timeoutMs?: number }} BridgeRequest
 * @typedef {{
 *   name: string, toolset: string, title: string, description: string, methods: string[],
 *   inputSchema: Record<string, any>,
 *   resolveMethod?: (args?: Record<string, any>) => string,
 *   request?: (args: Record<string, any>, context?: { workspace?: string }) => BridgeRequest,
 *   kind?: string, confirm?: boolean, destructive?: boolean, mutates?: boolean, openWorld?: boolean,
 *   hardware?: boolean, operation?: string,
 *   cancellable?: boolean | ((args?: Record<string, any>) => boolean),
 *   plan?: (params: Record<string, any>) => BridgeRequest & { context?: Record<string, any> },
 *   result?: (value: any, args?: Record<string, any>, context?: { workspace?: string }) => any
 * }} ToolDefinition
 */

/** @type {ToolDefinition[]} */
const TOOLS = [
    ...WORKSPACE_TOOLS,
    ...PROBE_TOOLS,
    ...FLASH_TOOLS,
    ...VARIABLE_TOOLS,
    ...RTT_TOOLS,
    ...PERIPHERAL_TOOLS,
    ...DEBUG_TOOLS,
    ...CUBEMX_TOOLS
];

// Only batch/aggregate tools without native domain cursors accept snapshot continuation.
// Tools with native start/count/nextStart pagination (variables_list, peripherals_list, svd_list, debug_inspect)
// keep a single pagination mechanism to avoid cursor ambiguity.
const paged = new Set([
    "elf_analyze",
    "variables_read",
    "rtos_snapshot",
    "cubemx_query",
    "peripherals_read",
    "cubemx_inspect",
    "debug_evaluate",
    "workspace_status",
    "cubemx_prepare"
]);
for (const tool of TOOLS) {
    if (paged.has(tool.name)) {
        const schema = tool.inputSchema;
        schema.properties.resultCursor = { type: "string" };
        if (schema.required) {
            schema.oneOf = [{ required: schema.required }];
            delete schema.required;
        }
        if (schema.oneOf) schema.oneOf.push({ required: ["resultCursor"] });
    }
    if (tool.name !== "workspace_list") {
        tool.inputSchema.properties.workspaceId = { type: "string", minLength: 1 };
    }
}

// Internal Bridge routes called directly by MCP server/preflight helpers rather than exposed as standalone tools.
const EXCLUDED_METHODS = Object.freeze(["debug.status"]);

function annotations(tool) {
    const observation = tool.methods.every((method) => OBSERVATION_METHODS.has(method)) && !tool.mutates;
    return {
        readOnlyHint: observation,
        destructiveHint: !!tool.destructive,
        idempotentHint:
            !tool.mutates && !tool.hardware && tool.methods.every((method) => READ_ONLY_METHODS.has(method)),
        openWorldHint: !!tool.openWorld
    };
}

function listing(tool) {
    return {
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: annotations(tool)
    };
}

function resolveMethod(tool, args = {}) {
    if (typeof tool?.resolveMethod === "function") return tool.resolveMethod(args || {});
    return tool?.operation || tool?.methods?.[0] || tool?.name || "";
}

function isCancellable(tool, args = {}) {
    if (typeof tool?.cancellable === "function") return Boolean(tool.cancellable(args || {}));
    return tool?.cancellable === true;
}

const METHOD_TOOLS = new Map();
for (const tool of TOOLS) {
    for (const method of tool.methods) {
        if (!METHOD_TOOLS.has(method)) METHOD_TOOLS.set(method, tool.name);
    }
}

function toolForMethod(method) {
    return METHOD_TOOLS.get(method) || method;
}

module.exports = {
    TOOLS,
    TOOLSETS,
    WORKSPACE_STATUS_SECTIONS,
    EXCLUDED_METHODS,
    annotations,
    listing,
    resolveMethod,
    isCancellable,
    toolForMethod
};
