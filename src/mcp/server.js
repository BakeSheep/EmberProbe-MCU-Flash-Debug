"use strict";
// EmberProbe MCP server (stdio). It is an Agent Bridge client: it validates schemas, maps
// confirmation interactions and converts results and diagnostics. Authentication, confirmation ID checks, input
// validation and hardware locking stay in the extension process.
const fs = require("fs");
const { SYSTEM_CLOCK } = require("../samplingClock");
const path = require("path");
const { fileURLToPath } = require("url");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const {
    CallToolRequestSchema,
    GetPromptRequestSchema,
    ListPromptsRequestSchema,
    ListToolsRequestSchema,
    RootsListChangedNotificationSchema,
    ErrorCode,
    McpError
} = require("@modelcontextprotocol/sdk/types.js");
const { AjvJsonSchemaValidator } = require("@modelcontextprotocol/sdk/validation/ajv-provider.js");
const { randomUUID } = require("node:crypto");
const {
    canonicalPath,
    resolveWorkspace,
    availableWorkspaces,
    refreshWorkspace,
    locate
} = require("../agent/bridgeLocator");
const { callVia } = require("../agent/client");
const flashCommon = require("../hardware/flashCommon");
const tools = require("./tools");
const results = require("./results");
const confirm = require("./confirm");
const prompts = require("./prompts");

const INSTRUCTIONS = [
    "EmberProbe controls real MCU hardware. Never guess a project, probe, serial, target or ELF.",
    "Outside the project use workspace_list then context_get(workspaceId). Pass contextId on later calls. Refresh after target or session changes.",
    "For a new project use standalone project_initialize with user approval. Bind the opened IDE before hardware calls.",
    "Use project_discover, config_get (backend capabilities), probe_list and, when requested, probe_scan_targets.",
    "Prefer chart_history_query for existing samples. Batch variable and peripheral reads.",
    "Show plans for flash_program, flash_verify, variables_write, peripherals_write, rtt_write, cubemx_execute and cubemx_start. Only the user can approve. Set remember only on explicit workspace approval. Sensitive config_set needs host approval.",
    "After timeout or unknown results check the relevant status (sampling_status, debug_status, rtt_status, cubemx_status, config_get) or readback. Never automatically repeat changes.",
    "The probe has one owner. On PROBE_BUSY wait or ask. Never bypass these tools with direct OpenOCD, probe-rs, GDB or CubeMX commands."
].join("\n");

function readVersion() {
    for (const file of [path.join(__dirname, "..", "package.json"), path.join(__dirname, "..", "..", "package.json")]) {
        try {
            const value = JSON.parse(fs.readFileSync(file, "utf8"));
            if (value.name === "emberprobe") return String(value.version);
        } catch {
            /* try the next layout */
        }
    }
    return "0.0.0";
}

function rootPath(uri) {
    try {
        return uri.startsWith("file:") ? fileURLToPath(uri) : "";
    } catch {
        return "";
    }
}

// The Bridge is request/response only, so progress notifications with just the elapsed time are sent at a fixed
// interval while waiting, so the client does not consider the call stalled.
async function withProgress(extra, work, clock, interval = 5000) {
    const progressToken = extra?._meta?.progressToken;
    if (progressToken === undefined) return work();
    const started = clock.now();
    const notify = () => {
        const seconds = Math.round((clock.now() - started) / 1000);
        extra
            .sendNotification({
                method: "notifications/progress",
                params: { progressToken, progress: seconds, message: `Waiting for EmberProbe (${seconds}s)` }
            })
            .catch(() => {});
        timer = clock.schedule(notify, interval);
    };
    let timer = clock.schedule(notify, interval);
    try {
        return await work();
    } finally {
        clock.cancel(timer);
    }
}

/**
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, call?: typeof callVia, progressIntervalMs?: number, registryDir?: string, clock?: typeof SYSTEM_CLOCK }} [options]
 */
function createServer(options = {}) {
    const env = options.env || process.env;
    const clock = options.clock || SYSTEM_CLOCK;
    const bridgeCall = options.call || callVia;
    const enabled = tools.TOOLS;
    const enabledPrompts = prompts.PROMPTS;
    const byName = new Map(enabled.map((tool) => [tool.name, tool]));
    const validator = new AjvJsonSchemaValidator();
    const validators = new Map(enabled.map((tool) => [tool.name, validator.getValidator(tool.inputSchema)]));
    const server = new Server(
        { name: "emberprobe", title: "EmberProbe", version: readVersion() },
        { capabilities: { tools: {}, prompts: {} }, instructions: INSTRUCTIONS }
    );
    let roots = null;
    const bindings = new Map();
    const initialize = require("./projectBootstrap").projectInitializer();
    const projects = new Map();
    function bind(located, selection = undefined) {
        const key = randomUUID();
        if (bindings.size >= 256) bindings.delete(bindings.keys().next().value);
        bindings.set(key, { located, selection });
        return key;
    }

    function channel() {
        const client = server.getClientVersion();
        return {
            name: "mcp",
            client: client ? `${client.name}/${client.version}` : "",
            instance: env.EMBERPROBE_BRIDGE_INSTANCE || undefined,
            ...(options.registryDir ? { registryDir: options.registryDir } : {})
        };
    }

    // Workspace lookup: EMBERPROBE_WORKSPACE > MCP roots (all file roots) > cwd.
    async function workspace() {
        if (env.EMBERPROBE_WORKSPACE) return [env.EMBERPROBE_WORKSPACE];
        if (server.getClientCapabilities()?.roots) {
            roots ||= server
                .listRoots()
                .then((value) => value.roots.map((root) => rootPath(root.uri)).filter(Boolean))
                .catch(() => []);
            const list = await roots;
            if (list.length) return list;
        }
        return [options.cwd || process.cwd()];
    }
    server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
        roots = null;
    });

    async function approve(result, extra) {
        if (!server.getClientCapabilities()?.elicitation) return null;
        const expires = Date.parse(result.expiresAt || "");
        const timeout = Number.isFinite(expires)
            ? Math.max(30000, Math.min(15 * 60000, expires - clock.now()))
            : 300000;
        try {
            return await confirm.elicit(server, result, { signal: extra.signal, timeout });
        } catch (error) {
            if (error?.code === "CONFIRMATION_DENIED") throw error;
            // A failed, timed-out or cancelled prompt counts as not approved and the operation does not run.
            throw Object.assign(confirm.denied(), { details: { reason: String(error?.message || error) } });
        }
    }

    async function runConfirmable(tool, args, call, target, extra) {
        const request = tool.request(args, { workspace: target });
        const params = { ...request.params };
        const execute = async (approval) =>
            results.success(
                confirm.withoutConfirmationId(await call(request.method, { ...params, ...approval }, request.timeoutMs))
            );
        if (args.confirmationId)
            return execute({ confirmationId: args.confirmationId, ...(args.remember ? { remember: true } : {}) });
        // Most methods answer an ID-less call with their own plan. A tool with `plan` (CubeMX generation)
        // asks a separate method for it, because its method only consumes a confirmation.
        const planned = tool.plan?.(params);
        const first = planned
            ? await call(planned.method, planned.params, planned.timeoutMs)
            : await call(request.method, params, request.timeoutMs);
        // Without a required confirmation the method already ran, or a remembered permission covers the plan.
        if (!first?.confirmationRequired) return planned ? execute({}) : results.success(first);
        const plan = planned ? { ...planned.context, ...first } : first;
        const approval = await approve(plan, extra);
        if (!approval)
            return results.success(confirm.pending(plan, params.requestId ? { requestId: params.requestId } : {}));
        return execute(approval);
    }

    async function runFlash(tool, args, call, target, extra, binding) {
        const program = tool.operation !== "flash.verify";
        const options = {
            workspace: target,
            program,
            elf: args.elf,
            target: args.target,
            probe: args.probe,
            transport: args.transport,
            "probe-serial": args.probeSerial,
            "adapter-speed-khz": args.adapterSpeedKhz
        };
        // Only the chat round trip within the same bound context can reuse a preflight.
        // The host still validates the one-use approval, ELF digest, target and physical probe on execute.
        const pending = binding?.pendingFlash;
        let plan;
        if (pending && args.confirmationId === pending.id) {
            delete binding.pendingFlash;
            if (
                pending.operation !== tool.operation ||
                pending.options !== JSON.stringify(options) ||
                pending.expires <= clock.now()
            )
                throw Object.assign(new Error("Flash inputs changed or approval expired"), {
                    code: "FLASH_CONFIRMATION_INVALID"
                });
            plan = pending.plan;
        } else
            plan = await flashCommon.preflight(options, {
                call: (_workspace, method, params, timeoutMs) => call(method, params, timeoutMs)
            });

        if (tool.operation === "flash.plan") return results.success(plan);
        // Preflight not ready: report diagnostics and notes directly without asking for confirmation.
        if (!plan.ready) return results.rejected({ ok: false, type: "preflight", ...plan });
        if (!fs.existsSync(plan.elf) || !flashCommon.safeFlashPlan(plan))
            return results.rejected({ ok: false, type: "preflight", ...plan, notes: [...plan.notes, "Unsafe plan"] });
        const identity = flashCommon.flashRequest(plan);
        const execute = async (approval) => {
            const executed = await call(
                tool.operation,
                { ...identity, ...approval },
                flashCommon.flashBridgeTimeoutMs(plan)
            );
            const value = { preflight: plan, ...confirm.withoutConfirmationId(executed) };
            return Number.isInteger(executed?.code) && executed.code !== 0
                ? results.rejected(value)
                : results.success(value);
        };
        if (args.confirmationId)
            return execute({
                confirmationId: args.confirmationId,
                ...(program && args.remember ? { remember: true } : {})
            });
        const authorization = await call("flash.authorize", { ...identity, operation: tool.operation });
        // The Bridge may authorize through remembered permission or the explicit full-access workspace grant.
        if (authorization?.authorized === true)
            return execute({}).then((value) => {
                value.structuredContent.authorization = authorization;
                return value;
            });
        if (!authorization?.confirmationRequired) return results.success({ preflight: plan, authorization });
        const approval = await approve({ ...identity, ...authorization }, extra);
        if (!approval) {
            if (binding?.selection && authorization.confirmationId) {
                const expires = Date.parse(authorization.expiresAt);
                binding.pendingFlash = {
                    id: authorization.confirmationId,
                    operation: tool.operation,
                    options: JSON.stringify(options),
                    plan,
                    expires: Math.min(clock.now() + 300000, Number.isFinite(expires) ? expires : Infinity)
                };
            }
            return results.success(confirm.pending({ preflight: plan, ...authorization }));
        }
        return execute(program ? approval : { confirmationId: approval.confirmationId });
    }

    async function run(tool, input, extra) {
        try {
            const { workspaceId, contextId, ...args } = input;
            const via = channel();
            const opts = { ...via, env: { ...process.env, ...env }, explicit: !!env.EMBERPROBE_WORKSPACE };
            if (tool.name === "project_initialize") {
                const value = await initialize(args, opts.env, approve, extra);
                if (!value.generated) return results.success(value);
                const id = randomUUID();
                if (projects.size >= 32) projects.delete(projects.keys().next().value);
                const { dev, ino } = fs.statSync(value.directory);
                projects.set(id, { root: value.directory, dev, ino });
                const result = { ...value, workspaceId: id };
                return value.build?.error ? results.rejected(result) : results.success(result);
            }
            if (tool.name === "workspace_list") {
                const workspaces = availableWorkspaces(opts)
                    .slice(0, 64)
                    .map((entry) => {
                        const located = locate(entry.primaryWorkspace, {
                            entries: [entry],
                            instance: entry.instanceId
                        });
                        return {
                            workspaceId: bind(located),
                            name: path.basename(entry.primaryWorkspace),
                            host: entry.hostApp,
                            window: entry.instanceId.slice(0, 8)
                        };
                    });
                return results.success({ workspaces });
            }
            let binding = bindings.get(contextId || workspaceId);
            if (workspaceId && projects.has(workspaceId)) {
                const { root, dev, ino } = projects.get(workspaceId);
                const current = fs.lstatSync(root, { throwIfNoEntry: false });
                if (!current?.isDirectory() || current.dev !== dev || current.ino !== ino)
                    throw Object.assign(new Error("The generated directory changed. Select the project again."), {
                        code: "CONTEXT_STALE"
                    });
                const matches = availableWorkspaces(opts).filter(
                    (e) => canonicalPath(e.primaryWorkspace) === canonicalPath(root)
                );
                if (matches.length !== 1)
                    throw Object.assign(
                        new Error(
                            "Open this exact project in a trusted IDE and enable Agent access. Do not repeat initialization."
                        ),
                        { code: matches.length ? "BRIDGE_AMBIGUOUS" : "BRIDGE_UNAVAILABLE" }
                    );
                binding = { located: locate(root, { entries: matches, instance: matches[0].instanceId }) };
                projects.delete(workspaceId);
                if (bindings.size >= 256) bindings.delete(bindings.keys().next().value);
                bindings.set(workspaceId, binding);
            }
            if ((contextId || workspaceId) && (!binding || !!contextId !== !!binding.selection))
                throw Object.assign(new Error("Select the project again with workspace_list and context_get"), {
                    code: "CONTEXT_STALE"
                });
            const folders = binding ? [binding.located.primaryWorkspace] : await workspace();
            const located = binding
                ? refreshWorkspace(binding.located)
                : options.call
                  ? null
                  : resolveWorkspace(folders, opts);
            const target = located?.primaryWorkspace || folders[0];
            const call = (method, params, timeoutMs) => {
                extra.signal?.throwIfAborted();
                return bridgeCall(
                    { ...via, located },
                    target,
                    method,
                    binding?.selection ? { ...params, _expectedSelection: binding.selection } : params,
                    timeoutMs,
                    [
                        "project.build",
                        "config.set",
                        "probe.scan.targets",
                        "svd.download",
                        "chart.history.query",
                        "variables.sample",
                        "cubemx.execute"
                    ].includes(method)
                        ? extra.signal
                        : undefined
                );
            };
            if (tool.kind === "flash") return await runFlash(tool, args, call, target, extra, binding);
            if (tool.confirm) return await runConfirmable(tool, args, call, target, extra);
            const request = tool.request(args, { workspace: target });
            const value = await call(request.method, request.params || {}, request.timeoutMs);
            if (tool.name === "context_get" && located) {
                const { selection, ...data } = value;
                if (!selection) throw Object.assign(new Error("Host cannot bind a context"), { code: "CONTEXT_STALE" });
                return results.success({ ...data, workspace: target, contextId: bind(located, selection) });
            }
            return results.success(tool.result ? tool.result(value, args, { workspace: target }) : value);
        } catch (error) {
            return results.failure(error, tool.methods.at(-1));
        }
    }

    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: enabled.map(tools.listing) }));
    server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: enabledPrompts.map(prompts.listing) }));
    server.setRequestHandler(GetPromptRequestSchema, (request) => {
        const prompt = enabledPrompts.find((item) => item.name === request.params.name);
        if (!prompt) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${request.params.name}`);
        const goal = String(request.params.arguments?.goal || "").trim();
        return {
            description: prompt.description,
            messages: [{ role: "user", content: { type: "text", text: prompts.promptText(prompt, goal) } }]
        };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        const tool = byName.get(request.params.name);
        if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
        const args = request.params.arguments || {};
        const checked = validators.get(tool.name)(args);
        if (!checked.valid)
            return results.failure(
                Object.assign(new Error(`Invalid arguments for ${tool.name}: ${checked.errorMessage}`), {
                    code: "INVALID_PARAMS",
                    category: "input",
                    retryable: false
                }),
                tool.methods.at(-1)
            );
        return withProgress(extra, () => run(tool, args, extra), clock, options.progressIntervalMs);
    });
    return server;
}

async function main(registryDir) {
    // stdout carries only the MCP protocol; any unexpected log goes to stderr.
    console.log = console.error;
    console.info = console.error;
    const server = createServer({ registryDir });
    await server.connect(new StdioServerTransport());
}

if (require.main === module)
    main().catch((error) => {
        process.stderr.write(`EmberProbe MCP server failed: ${error?.stack || error}\n`);
        process.exit(1);
    });

module.exports = { createServer, INSTRUCTIONS, main };
