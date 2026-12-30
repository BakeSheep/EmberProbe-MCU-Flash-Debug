"use strict";
const crypto = require("crypto");
const {
    str,
    bool,
    strings,
    object,
    confirmation,
    cubemx2Operation,
    cubemx2CandidateHash,
    candidateHash,
    workspacePath
} = require("./common");

function cubemxRequest(method, args, context, timeoutMs = 30000) {
    const params = {};
    if (args.candidatePath) {
        params.candidatePath = workspacePath(context, args.candidatePath);
        params.candidateHash = candidateHash(params.candidatePath);
    } else if (args.candidateHash) params.candidateHash = args.candidateHash;
    params.requestId = args.requestId || crypto.randomUUID();
    return { method, params, timeoutMs };
}

function cubemxPlan(params) {
    return {
        method: "cubemx.prepare",
        params: {
            summary: true,
            full: false,
            ...(params.candidatePath
                ? { candidatePath: params.candidatePath, candidateHash: params.candidateHash }
                : params.candidateHash
                  ? { candidateHash: params.candidateHash }
                  : {})
        },
        timeoutMs: 30000,
        context: params.candidatePath ? { candidatePath: params.candidatePath } : {}
    };
}

function withoutApproval(result) {
    if (!result || typeof result !== "object" || !("confirmationId" in result)) return result;
    const { confirmationId: _id, expiresAt: _expiresAt, choices: _choices, question: _question, ...rest } = result;
    return {
        ...rest,
        nextStep: rest.candidateHash
            ? `To apply this plan, call cubemx_generate with candidateHash ${rest.candidateHash}; that call enforces workspace approval.`
            : "To apply this plan, call cubemx_generate with the same candidatePath; that call enforces workspace approval."
    };
}

const CUBEMX_TOOLS = [
    {
        name: "cubemx_inspect",
        title: "Inspect CubeMX",
        toolset: "cubemx",
        description: "Inspect CubeMX: summary, keys, commands (CubeMX2 CLI list), quick_check, or status.",
        methods: ["cubemx.inspect", "cubemx.status"],
        inputSchema: object({
            mode: str("", { enum: ["summary", "keys", "commands", "quick_check", "status"], default: "summary" }),
            prefix: str(),
            operationId: str(),
            requestId: str(),
            summary: bool()
        }),
        resolveMethod: (args) => (args?.mode === "status" ? "cubemx.status" : "cubemx.inspect"),
        request: (args) => {
            const mode = args.mode || "summary";
            if (mode === "status") {
                const params = {};
                if (args.operationId !== undefined) params.operationId = args.operationId;
                if (args.requestId !== undefined) params.requestId = args.requestId;
                if (args.summary !== undefined) params.summary = args.summary;
                return { method: "cubemx.status", params };
            }
            if (mode === "commands" || mode === "quick_check") {
                return { method: "cubemx.inspect", params: { mode } };
            }
            return {
                method: "cubemx.inspect",
                params: {
                    mode,
                    summary: mode !== "keys",
                    full: mode === "keys" && !args.prefix,
                    ...(args.prefix ? { prefix: args.prefix } : {})
                }
            };
        }
    },
    {
        name: "cubemx_query",
        title: "Query CubeMX2",
        toolset: "cubemx",
        description:
            "Run read-only CubeMX2 commands on workspace .ioc2, or on a cubemx_prepare candidateHash (see cubemx_inspect(commands)).",
        methods: ["cubemx.query"],
        inputSchema: object(
            {
                operations: { type: "array", minItems: 1, maxItems: 64, items: cubemx2Operation },
                candidateHash: cubemx2CandidateHash
            },
            ["operations"]
        ),
        resolveMethod: () => "cubemx.query",
        request: (args) => ({
            method: "cubemx.query",
            params: {
                operations: args.operations,
                ...(args.candidateHash ? { candidateHash: args.candidateHash } : {})
            },
            timeoutMs: 360000
        })
    },
    {
        name: "cubemx_prepare",
        title: "Prepare CubeMX candidate",
        toolset: "cubemx",
        description: "Stage .ioc changes/deletions/candidatePath or .ioc2 operations; returns candidateHash and diff.",
        methods: ["cubemx.prepare", "cubemx.candidate"],
        mutates: true,
        inputSchema: object({
            full: bool(),
            candidatePath: str(),
            outputPath: str(),
            changes: { type: "object", additionalProperties: { type: "string" } },
            deletions: strings(),
            changesFile: str(),
            operations: { type: "array", minItems: 1, maxItems: 64, items: cubemx2Operation }
        }),
        resolveMethod: () => "cubemx.prepare",
        request: (args, context) => ({
            method: "cubemx.prepare",
            params: {
                summary: !args.full,
                full: !!args.full,
                ...(args.candidatePath ? { candidatePath: workspacePath(context, args.candidatePath) } : {}),
                ...(args.outputPath ? { outputPath: workspacePath(context, args.outputPath) } : {}),
                ...(args.changes ? { changes: args.changes } : {}),
                ...(args.deletions ? { deletions: args.deletions } : {}),
                ...(args.changesFile ? { changesFile: workspacePath(context, args.changesFile) } : {}),
                ...(args.operations ? { operations: args.operations } : {})
            },
            timeoutMs: args.operations ? 360000 : 30000
        }),
        result: withoutApproval
    },
    {
        name: "cubemx_generate",
        title: "Generate CubeMX code",
        toolset: "cubemx",
        description: "Generate CubeMX/CubeMX2 code; wait=true (default) waits, false runs in background.",
        methods: ["cubemx.execute", "cubemx.start"],
        confirm: true,
        destructive: true,
        cancellable: (args) => args?.wait !== false,
        inputSchema: object({
            wait: bool(),
            candidatePath: str(),
            candidateHash: cubemx2CandidateHash,
            requestId: str(),
            ...confirmation
        }),
        resolveMethod: (args) => (args?.wait === false ? "cubemx.start" : "cubemx.execute"),
        request: (args, context) =>
            cubemxRequest(
                args.wait === false ? "cubemx.start" : "cubemx.execute",
                args,
                context,
                args.wait === false ? 30000 : 360000
            ),
        plan: cubemxPlan
    },
    {
        name: "cubemx_operation",
        title: "CubeMX check or cancel",
        toolset: "cubemx",
        description: "Start sandbox deep_check or cancel a running CubeMX job.",
        methods: ["cubemx.check", "cubemx.cancel"],
        mutates: true,
        inputSchema: object(
            {
                action: str("", { enum: ["deep_check", "cancel"] }),
                operationId: str("", { minLength: 1 })
            },
            ["action"]
        ),
        resolveMethod: (args) => (args?.action === "cancel" ? "cubemx.cancel" : "cubemx.check"),
        request: (args) => {
            if (args.action === "cancel") {
                if (!args.operationId) {
                    throw Object.assign(new Error("Specify operationId to cancel"), { code: "INVALID_PARAMS" });
                }
                return { method: "cubemx.cancel", params: { operationId: args.operationId } };
            }
            return { method: "cubemx.check", params: { mode: "deep" } };
        }
    },
    {
        name: "cubemx_init",
        title: "Init STM32 project",
        toolset: "cubemx",
        description: "Init .ioc/.ioc2 project inside trusted workspace (optional new/empty relative directory).",
        methods: ["cubemx.init"],
        confirm: true,
        destructive: true,
        cancellable: true,
        inputSchema: {
            ...object(
                {
                    name: str("", { pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" }),
                    directory: str("Optional new/empty workspace-relative directory", { maxLength: 512 }),
                    mcu: str("Classic CubeMX (.ioc) MCU name, e.g. STM32F407VGTx", {
                        pattern: "^STM32[A-Za-z0-9()_-]{4,40}$"
                    }),
                    cpn: str("CubeMX2 (.ioc2) part number, e.g. STM32C593RGT6", {
                        pattern: "^STM32[A-Z0-9]{4,32}$"
                    }),
                    content: str("Existing classic .ioc file text", { minLength: 1, maxLength: 1048576 }),
                    confirmationId: confirmation.confirmationId
                },
                ["name"]
            ),
            oneOf: [{ required: ["cpn"] }, { required: ["mcu"] }, { required: ["content"] }]
        },
        resolveMethod: () => "cubemx.init",
        request: ({ confirmationId: _cid, ...params }) => ({
            method: "cubemx.init",
            params,
            timeoutMs: 600000
        })
    }
];

module.exports = { CUBEMX_TOOLS, cubemxRequest, cubemxPlan, withoutApproval };
