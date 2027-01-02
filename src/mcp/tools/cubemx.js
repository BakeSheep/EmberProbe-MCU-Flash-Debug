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
        params.candidateHash = candidateHash(params.candidatePath, context?.workspace);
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

function withoutApproval(result, args = {}) {
    if (!result || typeof result !== "object") return result;
    if (!args.full && Array.isArray(result.operationResults)) {
        result = {
            ...result,
            operationResults: result.operationResults.map((item) => {
                if (
                    !item.data ||
                    JSON.stringify(item.data).length < 256 ||
                    item.error ||
                    item.data.error ||
                    item.data.warnings
                )
                    return item;
                const { data, ...rest } = item;
                return { ...rest, dataOmitted: true, message: data.message, status: data.status };
            })
        };
    }
    if (!("confirmationId" in result)) return result;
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
        description: "Inspect CubeMX: summary, keys, commands, quick_check, or status.",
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
                if (args.prefix !== undefined) {
                    throw Object.assign(new Error("prefix does not apply to cubemx_inspect(mode='status')"), {
                        code: "INVALID_PARAMS"
                    });
                }
                const params = {};
                if (args.operationId !== undefined) params.operationId = args.operationId;
                if (args.requestId !== undefined) params.requestId = args.requestId;
                params.summary = args.summary ?? true;
                return { method: "cubemx.status", params };
            }
            if (args.operationId !== undefined || args.requestId !== undefined || args.summary !== undefined) {
                throw Object.assign(
                    new Error("operationId, requestId, and summary apply only to cubemx_inspect(mode='status')"),
                    { code: "INVALID_PARAMS" }
                );
            }
            if (mode === "commands" || mode === "quick_check") {
                if (args.prefix !== undefined) {
                    throw Object.assign(new Error(`prefix does not apply to cubemx_inspect(mode='${mode}')`), {
                        code: "INVALID_PARAMS"
                    });
                }
                return { method: "cubemx.inspect", params: { mode } };
            }
            return {
                method: "cubemx.inspect",
                params: {
                    mode,
                    summary: true,
                    full: false,
                    ...(args.prefix ? { prefix: args.prefix } : {})
                }
            };
        }
    },
    {
        name: "cubemx_query",
        title: "Query CubeMX",
        toolset: "cubemx",
        description: "Query .ioc (local DB) or .ioc2/candidateHash; filter ('a|b') narrows, full adds raw metadata.",
        methods: ["cubemx.query"],
        inputSchema: object(
            {
                operations: { type: "array", minItems: 1, maxItems: 64, items: cubemx2Operation },
                candidateHash: cubemx2CandidateHash,
                filter: str("", { minLength: 1, maxLength: 256 }),
                full: bool()
            },
            ["operations"]
        ),
        resolveMethod: () => "cubemx.query",
        request: (args) => ({
            method: "cubemx.query",
            params: {
                operations: args.operations,
                full: args.full ?? false,
                ...(args.candidateHash ? { candidateHash: args.candidateHash } : {}),
                ...(args.filter ? { filter: args.filter } : {})
            },
            timeoutMs: 360000
        })
    },
    {
        name: "cubemx_prepare",
        title: "Prepare CubeMX candidate",
        toolset: "cubemx",
        description: "Stage .ioc changes or .ioc2 operations (candidateHash appends; unescaped keys).",
        methods: ["cubemx.prepare", "cubemx.candidate"],
        mutates: true,
        inputSchema: object({
            full: bool(),
            candidatePath: str(),
            candidateHash: cubemx2CandidateHash,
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
                ...(args.candidateHash ? { candidateHash: args.candidateHash } : {}),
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
        description: "Generate CubeMX/CubeMX2 code; wait=true (default) waits, false runs async.",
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
        description: "Run sandbox deep_check (wait=true blocks) or cancel a CubeMX job.",
        methods: ["cubemx.check", "cubemx.cancel"],
        mutates: true,
        cancellable: (args) => args?.action === "deep_check" && args?.wait === true,
        inputSchema: object(
            {
                action: str("", { enum: ["deep_check", "cancel"] }),
                operationId: str("", { minLength: 1 }),
                wait: bool()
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
            if (args.operationId !== undefined) {
                throw Object.assign(
                    new Error("operationId applies only to action='cancel'; deep_check inspects the active project"),
                    { code: "INVALID_PARAMS" }
                );
            }
            return {
                method: "cubemx.check",
                params: { mode: "deep", ...(args.wait !== undefined ? { wait: !!args.wait } : {}) },
                ...(args.wait ? { timeoutMs: 360000 } : {})
            };
        }
    },
    {
        name: "cubemx_init",
        title: "Init STM32 project",
        toolset: "cubemx",
        description: "Init .ioc/.ioc2 in trusted workspace (optional new/empty relative dir).",
        methods: ["cubemx.init"],
        confirm: true,
        destructive: true,
        cancellable: true,
        inputSchema: {
            ...object(
                {
                    name: str("", { pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" }),
                    directory: str("Relative dir", { maxLength: 512 }),
                    mcu: str(".ioc MCU (e.g. STM32F407VGTx)", {
                        pattern: "^STM32[A-Za-z0-9()_-]{4,40}$"
                    }),
                    cpn: str(".ioc2 CPN (e.g. STM32C593RGT6)", {
                        pattern: "^STM32[A-Z0-9]{4,32}$"
                    }),
                    content: str(".ioc text", { minLength: 1, maxLength: 1048576 }),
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
