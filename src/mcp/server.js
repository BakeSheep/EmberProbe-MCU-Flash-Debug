"use strict";
// EmberProbe MCP server (stdio). It is an Agent Bridge client: it validates schemas, maps
// confirmation interactions, routes via stable workspaceId, and converts results and diagnostics.
// Authentication, confirmation ID checks, input validation and hardware locking stay in the extension host.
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
const { createSchemaValidator } = require("../schemaValidator");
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
const { createResultPages } = require("./resultPages");
const { project } = require("./projections");
const confirm = require("./confirm");
const prompts = require("./prompts");

const INSTRUCTIONS = [
    "EmberProbe controls real MCU hardware. Never guess a project, probe, serial, target, or ELF.",
    "Call workspace_list to select a project window and pass workspaceId (optional when cwd/roots matches one workspace).",
    "Use workspace_status (default overview <1 KB; request sections as needed) and workspace_config for updates.",
    "For builds, run the project's native build command in your shell; use workspace_sync({ saveDocuments: true, refreshElf: false }) before building and workspace_sync({ refreshElf: true }) after to reload ELF symbols.",
    "Use probe_list(scanTargets: true) for chip IDs, probe_select(rebindTarget: true) after board swaps, and flash_plan before flashing.",
    "Variable paths support <ptr>.value, ptr->field, buf[0:4], and file.c::var. Prefer chart_history_query and rtt_read(waitMs, minBytes). Batch reads.",
    "When confirmationRequired is returned (flash_program, flash_verify, variables_write, peripherals_write, rtt_write, cubemx_generate), show the plan and wait for explicit approval; set remember only on explicit workspace approval.",
    "After a timeout or status 'unknown', query current state first. Never auto-retry state-changing calls.",
    "One owner holds the probe at a time. On PROBE_BUSY wait or stop the owner. Never bypass MCP with direct OpenOCD, probe-rs, or GDB calls."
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

// The Bridge is request/response only, so progress notifications with elapsed time keep clients alive.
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

function compactFlashSuccess(executed, plan, authorization) {
    const cleaned = confirm.withoutConfirmationId(executed);
    if (!cleaned || typeof cleaned !== "object") return cleaned;
    const { commands: _commands, lines: _lines, ...rest } = cleaned;
    return {
        ...rest,
        target: plan.target,
        probe: plan.probe,
        ...(authorization ? { authorization } : {})
    };
}

function assertBatchResult(value) {
    if (value?.status === "error" && value.failed > 0 && value.succeeded === 0) {
        const first =
            value.registers?.find((item) => item?.error || item?.code) ||
            value.results?.find((item) => item?.error)?.error ||
            value.channels?.find((item) => item?.error)?.error ||
            value.variableErrors?.[0]?.error;
        throw Object.assign(new Error(first?.message || first?.error || "All batch items failed"), {
            code: first?.code || "BATCH_FAILED",
            details: value
        });
    }
}

async function resumePage(pages, scope, args, call, track) {
    if (Object.keys(args).length !== 1)
        throw Object.assign(new Error("Use resultCursor without other options"), { code: "INVALID_PARAMS" });
    const snapshotMethod = pages.methodOf(scope, args.resultCursor);
    if (snapshotMethod) track?.(snapshotMethod, "execute");
    const page = pages.read(scope, args.resultCursor);
    if (page.sessionId && page.stopEpoch !== undefined) {
        const savedMethod = snapshotMethod;
        const status = await call("debug.status", {});
        if (savedMethod) track?.(savedMethod, "execute");
        if (
            !status.paused ||
            status.inspectionBusy ||
            status.session?.id !== page.sessionId ||
            status.epoch !== page.stopEpoch ||
            status.inspectionEpoch !== page.inspectionEpoch
        ) {
            throw Object.assign(new Error("Debug state changed since the first page"), {
                code: "DEBUG_INSPECTION_STALE"
            });
        }
    }
    return results.success(page);
}

function listWindows(opts, bindWindow) {
    const workspaces = availableWorkspaces(opts)
        .slice(0, 64)
        .map((entry) => {
            const located = locate(entry.primaryWorkspace, {
                entries: [entry],
                instance: entry.instanceId
            });
            return {
                workspaceId: bindWindow(located),
                name: path.basename(entry.primaryWorkspace),
                host: entry.hostApp,
                window: entry.instanceId.slice(0, 8)
            };
        });
    return results.success({ workspaces });
}

const DEFAULT_TOOLSETS = Object.freeze(["core", "debug"]);
const VALID_TOOLSETS = new Set(tools.TOOLSETS);
const SKIP_SCAN_DIRS = new Set([
    ".git",
    "node_modules",
    "build",
    "dist",
    "out",
    "target",
    ".vscode",
    ".idea",
    "coverage"
]);

function parseToolsets(raw) {
    if (raw === undefined || raw === null) return { explicit: false, set: new Set(DEFAULT_TOOLSETS) };
    const text = String(raw).trim().toLowerCase();
    if (!text) return { explicit: false, set: new Set(DEFAULT_TOOLSETS) };
    if (text === "all" || text === "*") return { explicit: true, set: new Set(tools.TOOLSETS) };
    const tokens = text.split(/[\s,]+/).filter(Boolean);
    const hasModifiers = tokens.some((token) => token.startsWith("+") || token.startsWith("-"));
    const set = new Set(hasModifiers ? DEFAULT_TOOLSETS : ["core"]);
    for (const token of tokens) {
        if (token.startsWith("+")) {
            const name = token.slice(1);
            if (VALID_TOOLSETS.has(name)) set.add(name);
        } else if (token.startsWith("-")) {
            const name = token.slice(1);
            if (name !== "core") set.delete(name);
        } else if (VALID_TOOLSETS.has(token)) {
            set.add(token);
        }
    }
    set.add("core");
    return { explicit: true, set };
}

function isIocFile(name) {
    const lower = String(name || "").toLowerCase();
    return lower.endsWith(".ioc") || lower.endsWith(".ioc2");
}

function dirHasCubeMx(dir) {
    if (!dir || typeof dir !== "string") return false;
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return false;
    }
    const subdirs = [];
    for (const entry of entries) {
        if (entry.isFile() && isIocFile(entry.name)) return true;
        if (
            entry.isDirectory() &&
            !entry.name.startsWith(".") &&
            !SKIP_SCAN_DIRS.has(entry.name) &&
            subdirs.length < 32
        ) {
            subdirs.push(path.join(dir, entry.name));
        }
    }
    for (const sub of subdirs) {
        try {
            const children = fs.readdirSync(sub, { withFileTypes: true });
            if (children.some((entry) => entry.isFile() && isIocFile(entry.name))) return true;
        } catch {
            /* ignore unreadable subdirectory */
        }
    }
    return false;
}

function createToolsetState(rawSpec, server, workspace, locate) {
    const config = parseToolsets(rawSpec);
    let active = new Set(config.set);
    let lastTarget = null;
    let lastLocated = null;
    const scans = new Map();
    const bindings = new Map();

    function enabled(target, located, scan) {
        if (located?.hasCubeMx || bindings.get(target)) return true;
        if (scan && !scans.has(target)) scans.set(target, dirHasCubeMx(target));
        return scans.get(target) === true;
    }

    function sync(nextSet, notify) {
        const prevKey = [...active].sort().join(",");
        const nextKey = [...nextSet].sort().join(",");
        active = new Set(nextSet);
        if (notify && prevKey !== nextKey) {
            server.sendToolListChanged().catch(() => {});
            server.sendPromptListChanged().catch(() => {});
        }
    }

    async function resolve() {
        if (config.explicit) return config.set;
        const folders = lastTarget ? [lastTarget] : await workspace();
        let located;
        try {
            located = lastLocated ? refreshWorkspace(lastLocated) : locate(folders);
        } catch {
            // Listing tools also works before an IDE window is available.
        }
        const set = new Set(DEFAULT_TOOLSETS);
        const roots = located ? [located.primaryWorkspace] : folders;
        if (roots.some((root) => enabled(root, located, true))) set.add("cubemx");
        return set;
    }

    function observe(target, located, notify = true) {
        lastTarget = target;
        lastLocated = located;
        if (config.explicit) return;
        const next = new Set(DEFAULT_TOOLSETS);
        if (enabled(target, located, false)) next.add("cubemx");
        sync(next, notify);
    }

    function assertExplicit(tool) {
        if (config.explicit && !config.set.has(tool.toolset)) {
            return Object.assign(new Error(`Tool "${tool.name}" belongs to disabled toolset "${tool.toolset}"`), {
                code: "TOOLSET_DISABLED",
                category: "configuration",
                retryable: false,
                details: { toolset: tool.toolset }
            });
        }
        return null;
    }

    function assertAllowed(tool, target, located) {
        if (tool.toolset === "core") return;
        const err = assertExplicit(tool);
        if (err) throw err;
        if (tool.toolset === "cubemx" && !config.explicit) {
            if (!enabled(target, located, true)) {
                throw Object.assign(
                    new Error(
                        `Tool "${tool.name}" requires an STM32CubeMX (.ioc/.ioc2) workspace or EMBERPROBE_MCP_TOOLSETS=all`
                    ),
                    { code: "TOOLSET_DISABLED", stage: "validation", details: { toolset: "cubemx" } }
                );
            }
            if (!active.has("cubemx")) sync(new Set([...active, "cubemx"]), true);
        }
    }

    return {
        config,
        sync,
        resolve,
        observe,
        assertExplicit,
        assertAllowed,
        configured(target, located, iocPath) {
            if (config.explicit) return;
            if (!located) bindings.set(target, Boolean(iocPath));
            scans.delete(target);
            if (!iocPath) scans.set(target, dirHasCubeMx(target));
            observe(target, located ? { ...located, hasCubeMx: Boolean(iocPath) } : null);
        },
        resetRoots: () => {
            if (!config.explicit) {
                scans.clear();
                bindings.clear();
                lastTarget = null;
                lastLocated = null;
                void resolve()
                    .then((next) => sync(next, true))
                    .catch(() => {});
            }
        }
    };
}

function createWindowRegistry() {
    const bindings = new Map();
    const byInstanceKey = new Map();
    return {
        get: (workspaceId) => bindings.get(workspaceId),
        bind(located) {
            const instanceKey = `${located.instanceId || ""}|${canonicalPath(located.primaryWorkspace || "")}`;
            const existingId = byInstanceKey.get(instanceKey);
            if (existingId && bindings.has(existingId)) {
                bindings.get(existingId).located = located;
                return existingId;
            }
            const key = randomUUID();
            if (bindings.size >= 256) {
                const oldestKey = bindings.keys().next().value;
                const oldest = bindings.get(oldestKey);
                if (oldest?.instanceKey) byInstanceKey.delete(oldest.instanceKey);
                bindings.delete(oldestKey);
            }
            bindings.set(key, { located, instanceKey, pendingFlash: null });
            byInstanceKey.set(instanceKey, key);
            return key;
        }
    };
}

async function runFlashTool({ tool, args, call, target, extra, flashSlot, track, clock, approve }) {
    // Offline multi-image deployment preview via flash_plan(profile/scope).
    if (tool.operation === "flash.plan" && (args.profile !== undefined || args.scope !== undefined)) {
        const singleElfOverrides = ["elf", "target", "probe", "transport", "probeSerial", "adapterSpeedKhz"].filter(
            (key) => args[key] !== undefined
        );
        if (singleElfOverrides.length) {
            throw Object.assign(
                new Error(
                    `flash_plan(profile/scope) cannot be combined with single-ELF parameters: ${singleElfOverrides.join(", ")}`
                ),
                { code: "INVALID_PARAMS", stage: "validation" }
            );
        }
        track("deployment.plan", "plan");
        const depParams = {
            ...(args.profile !== undefined ? { profile: args.profile } : {}),
            ...(args.scope !== undefined ? { scope: args.scope } : {})
        };
        return results.success(await call("deployment.plan", depParams));
    }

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
    const pending = flashSlot.pendingFlash;
    let plan;
    if (pending && args.confirmationId === pending.id) {
        flashSlot.pendingFlash = null;
        if (
            pending.operation !== tool.operation ||
            pending.options !== JSON.stringify(options) ||
            pending.expires <= clock.now()
        )
            throw Object.assign(new Error("Flash inputs changed or approval expired"), {
                code: "FLASH_CONFIRMATION_INVALID",
                stage: "authorize"
            });
        plan = pending.plan;
    } else {
        track("flash.plan", "preflight");
        plan = await flashCommon.preflight(options, {
            call: (_workspace, method, params, timeoutMs) => {
                track(method, "preflight");
                return call(method, params, timeoutMs);
            }
        });
    }

    if (tool.operation === "flash.plan") {
        let deploymentProfiles;
        try {
            deploymentProfiles = await call("deployment.list", {});
        } catch {
            deploymentProfiles = undefined;
        }
        return results.success(deploymentProfiles !== undefined ? { ...plan, deploymentProfiles } : plan);
    }
    if (!plan.ready || !fs.existsSync(plan.elf) || !flashCommon.safeFlashPlan(plan))
        throw Object.assign(new Error(plan.ready ? "Unsafe flash plan" : "Flash preflight failed"), {
            code: "FLASH_PREFLIGHT_FAILED",
            stage: "preflight",
            details: { preflight: plan }
        });

    const identity = flashCommon.flashRequest(plan);
    const execute = async (approval, authorization) => {
        track(tool.operation, "execute");
        const executed = await call(
            tool.operation,
            { ...identity, ...approval },
            flashCommon.flashBridgeTimeoutMs(plan)
        );
        const failed = Number.isInteger(executed?.code) && executed.code !== 0;
        if (failed) {
            throw Object.assign(new Error("Flash operation failed"), {
                code: "FLASH_OPERATION_FAILED",
                stage: "execute",
                details: {
                    preflight: { ready: plan.ready, elf: plan.elf, target: plan.target, probe: plan.probe },
                    ...confirm.withoutConfirmationId(executed)
                }
            });
        }
        return results.success(compactFlashSuccess(executed, plan, authorization));
    };

    if (args.confirmationId)
        return execute({
            confirmationId: args.confirmationId,
            ...(program && args.remember ? { remember: true } : {})
        });

    track("flash.authorize", "authorize");
    const authorization = await call("flash.authorize", { ...identity, operation: tool.operation });
    if (authorization?.authorized === true) return execute({}, authorization);
    if (!authorization?.confirmationRequired) return results.success({ preflight: plan, authorization });
    track(tool.operation, "confirm");
    const approval = await approve({ ...identity, ...authorization }, extra);
    if (!approval) {
        if (authorization.confirmationId) {
            const expires = Date.parse(authorization.expiresAt);
            flashSlot.pendingFlash = {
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

/**
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, call?: typeof callVia, progressIntervalMs?: number, registryDir?: string, clock?: typeof SYSTEM_CLOCK, toolsets?: string }} [options]
 */
function createServer(options = {}) {
    const env = options.env || process.env;
    const clock = options.clock || SYSTEM_CLOCK;
    const bridgeCall = options.call || callVia;
    const pages = createResultPages(clock);
    const byName = new Map(tools.TOOLS.map((tool) => [tool.name, tool]));
    const validator = createSchemaValidator();
    const validators = new Map(tools.TOOLS.map((tool) => [tool.name, validator.getValidator(tool.inputSchema)]));
    const server = new Server(
        { name: "emberprobe", title: "EmberProbe", version: readVersion() },
        { capabilities: { tools: { listChanged: true }, prompts: { listChanged: true } }, instructions: INSTRUCTIONS }
    );
    let roots = null;
    // Stable window bindings: workspaceId -> { located, pendingFlash, instanceKey }.
    // Never invalidated by config, build, probe, or debug-step changes.
    const bindings = createWindowRegistry();
    const bindWindow = (located) => bindings.bind(located);
    const defaultPending = { pendingFlash: null };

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

    const routingOptions = () => ({
        ...channel(),
        env: { ...process.env, ...env },
        explicit: !!env.EMBERPROBE_WORKSPACE
    });
    const toolsets = createToolsetState(
        options.toolsets ?? env.EMBERPROBE_MCP_TOOLSETS,
        server,
        workspace,
        (folders) => (options.call ? null : resolveWorkspace(folders, routingOptions()))
    );

    server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
        roots = null;
        toolsets.resetRoots();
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

    async function runConfirmable(tool, args, call, target, extra, track) {
        const request = tool.request(args, { workspace: target });
        const params = { ...request.params };
        const execute = async (approval) => {
            track(request.method, "execute");
            const executed = await call(request.method, { ...params, ...approval }, request.timeoutMs);
            return results.success(confirm.withoutConfirmationId(executed));
        };
        if (args.confirmationId)
            return execute({ confirmationId: args.confirmationId, ...(args.remember ? { remember: true } : {}) });
        const planned = tool.plan?.(params);
        if (planned) track(planned.method, "plan");
        else track(request.method, "authorize");
        const first = planned
            ? await call(planned.method, planned.params, planned.timeoutMs)
            : await call(request.method, params, request.timeoutMs);
        if (!first?.confirmationRequired) return planned ? execute({}) : results.success(first);
        const plan = planned ? { ...planned.context, ...first } : first;
        track(request.method, "confirm");
        const approval = await approve(plan, extra);
        if (!approval)
            return results.success(confirm.pending(plan, params.requestId ? { requestId: params.requestId } : {}));
        return execute(approval);
    }

    async function run(tool, input, extra) {
        let activeMethod = tools.resolveMethod(tool, input);
        let activeStage = "request";
        const track = (method, stage = activeStage) => {
            if (method) activeMethod = method;
            if (stage) activeStage = stage;
        };
        try {
            const { workspaceId, ...args } = input;
            activeMethod = tools.resolveMethod(tool, args);
            const via = channel();
            const opts = routingOptions();
            if (tool.name === "workspace_list") {
                return listWindows(opts, bindWindow);
            }
            const binding = bindings.get(workspaceId);
            if (workspaceId !== undefined && !binding) {
                throw Object.assign(
                    new Error("Unknown or expired workspaceId; call workspace_list to select a project"),
                    { code: "CONTEXT_STALE" }
                );
            }
            const folders = binding ? [binding.located.primaryWorkspace] : await workspace();
            const located = binding
                ? refreshWorkspace(binding.located)
                : options.call
                  ? null
                  : resolveWorkspace(folders, opts);
            const target = located?.primaryWorkspace || folders[0];
            toolsets.assertAllowed(tool, target, located);
            toolsets.observe(target, located, true);
            const cancellable = tools.isCancellable(tool, args);
            const call = (method, params, timeoutMs) => {
                extra.signal?.throwIfAborted();
                track(method);
                return bridgeCall(
                    { ...via, located },
                    target,
                    method,
                    params,
                    timeoutMs,
                    cancellable ? extra.signal : undefined
                );
            };
            const scope = JSON.stringify([tool.name, workspaceId, target, located?.instanceId]);
            if (args.resultCursor !== undefined) return await resumePage(pages, scope, args, call, track);
            const flashSlot = binding || defaultPending;
            if (tool.kind === "flash")
                return await runFlashTool({ tool, args, call, target, extra, flashSlot, track, clock, approve });
            if (tool.confirm) return await runConfirmable(tool, args, call, target, extra, track);
            const request = tool.request(args, { workspace: target });
            track(request.method, "execute");
            const value = await call(request.method, request.params || {}, request.timeoutMs);
            assertBatchResult(value);
            if (tool.name === "workspace_config") {
                const iocPath = value?.config?.iocPath ?? args.iocPath ?? args.settings?.iocPath;
                if (iocPath !== undefined) toolsets.configured(target, located, iocPath);
            }
            const output = project(tool.name, tool.result ? tool.result(value, args, { workspace: target }) : value);
            return results.success(
                tool.inputSchema.properties.resultCursor ? pages.first(scope, output, request.method) : output
            );
        } catch (error) {
            return results.failure(error, { tool: tool.name, action: activeMethod, stage: activeStage });
        }
    }

    server.setRequestHandler(ListToolsRequestSchema, async () => {
        const set = await toolsets.resolve();
        toolsets.sync(set, false);
        return { tools: tools.TOOLS.filter((tool) => set.has(tool.toolset)).map(tools.listing) };
    });
    server.setRequestHandler(ListPromptsRequestSchema, async () => {
        const set = await toolsets.resolve();
        toolsets.sync(set, false);
        return { prompts: prompts.PROMPTS.filter((prompt) => set.has(prompt.toolset)).map(prompts.listing) };
    });
    server.setRequestHandler(GetPromptRequestSchema, async (request) => {
        const prompt = prompts.PROMPTS.find((item) => item.name === request.params.name);
        if (!prompt) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${request.params.name}`);
        if (toolsets.config.explicit && !toolsets.config.set.has(prompt.toolset)) {
            throw new McpError(
                ErrorCode.InvalidParams,
                `Prompt "${prompt.name}" belongs to disabled toolset "${prompt.toolset}"`
            );
        }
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
        const disabled = toolsets.assertExplicit(tool);
        if (disabled) {
            return results.failure(disabled, {
                tool: tool.name,
                action: tools.resolveMethod(tool, args),
                stage: "validation"
            });
        }
        const checked = validators.get(tool.name)(args);
        if (!checked.valid)
            return results.failure(
                Object.assign(new Error(`Invalid arguments for ${tool.name}: ${checked.errorMessage}`), {
                    code: "INVALID_PARAMS",
                    category: "input",
                    retryable: false
                }),
                { tool: tool.name, action: tools.resolveMethod(tool, args), stage: "validation" }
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

module.exports = { createServer, INSTRUCTIONS, main, parseToolsets };
