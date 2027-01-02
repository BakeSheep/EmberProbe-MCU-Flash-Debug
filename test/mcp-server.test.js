"use strict";
// In-process MCP server against a real Agent Bridge: confirmation accept/decline/expiry, fallback without elicitation,
// confirmation IDs never leak, timeouts treated as unknown, cancellation forwarding, relocation after roots change,
// progress notifications and argument validation. Sensitive routes use the real authorization, flash, peripheral,
// CubeMX and debug check services, and confirmation messages render from the Bridge's real response shape.
const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const YAML = require("yaml");
const {
    ElicitRequestSchema,
    ListRootsRequestSchema,
    CallToolResultSchema
} = require("@modelcontextprotocol/sdk/types.js");
const { AgentService } = require("../src/services/agentService");
const { AgentBridge } = require("../src/agentBridge");
const { BridgeRegistry } = require("../src/services/bridgeRegistry");
const { REGISTRY_DIR } = require("../src/agent/bridgeLocator");
const flashCommon = require("../src/hardware/flashCommon");
const { normalizeFileIdentity } = require("../src/fileIdentity");
const { createServer } = require("../src/mcp/server");
const confirm = require("../src/mcp/confirm");
const { configSnippet, launcherSource } = require("../src/services/mcpRegistration");
const { WriteAuthorization, writeConnectionIdentity } = require("../src/writeAuthorization");
const { PeripheralWriteAuthorization } = require("../src/peripheralWriteAuthorization");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { FirmwareRecord } = require("../src/services/firmwareRecord");
const { AgentFlashService } = require("../src/services/agentFlashService");
const { SvdPeripheralService } = require("../src/services/svdPeripheralService");
const { CubeMxService } = require("../src/services/cubemxService");
const { parseIoc } = require("../src/services/cubemxProject");
const { AgentDebugInspection } = require("../src/services/agentDebugInspection");
const { DebugSessionBridge } = require("../src/services/debugSessionBridge");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { encodeValue, decodeValue, decodeValueText } = require("../src/elfSymbols");
const { minimalElf } = require("./helpers/elf-fixture");
const { createFixture } = require("./helpers/service-fixture");
const { waitFor } = require("./helpers/wait");

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mcp-server-")));
const storageDir = path.join(base, "storage");
process.env.EMBERPROBE_BRIDGE_REGISTRY = path.join(storageDir, REGISTRY_DIR);
delete process.env.EMBERPROBE_BRIDGE_INSTANCE;
delete process.env.EMBERPROBE_WORKSPACE;

function memoryStorage() {
    const values = new Map();
    return {
        get: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
        update: async (key, value) => {
            if (value === undefined) values.delete(key);
            else values.set(key, value);
        }
    };
}

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

async function startBridge(workspace, handlers) {
    fs.mkdirSync(workspace, { recursive: true });
    const calls = [];
    const wrapped = Object.fromEntries(
        Object.entries(handlers).map(([method, handler]) => [
            method,
            async (params, context) => {
                calls.push({ method, params });
                return handler(params, calls, context);
            }
        ])
    );
    const metas = [];
    const service = new AgentService({
        Bridge: AgentBridge,
        workspaceProvider: () => workspace,
        registry: new BridgeRegistry({ storageDir, hostApp: "Test Host" }),
        onAudit: ({ channel, client }) => metas.push({ channel, client }),
        handlers: wrapped
    });
    await service.start();
    return { service, calls, metas };
}

async function connect({ factory = createServer, elicitation, roots, answer, env = {}, progressIntervalMs } = {}) {
    const server = factory({ env: { ...env }, cwd: base, progressIntervalMs });
    const capabilities = {};
    if (elicitation) capabilities.elicitation = {};
    if (roots) capabilities.roots = { listChanged: true };
    const client = new Client({ name: "test-client", version: "9.9.9" }, { capabilities });
    const elicitations = [];
    if (elicitation)
        client.setRequestHandler(ElicitRequestSchema, async (request) => {
            elicitations.push(request.params);
            return typeof answer === "function" ? answer(request.params) : answer;
        });
    const state = { roots: roots || [], rootCalls: 0 };
    if (roots)
        client.setRequestHandler(ListRootsRequestSchema, async () => {
            state.rootCalls++;
            return {
                roots: state.roots.map((dir) => ({ uri: pathToFileURL(dir).href, name: path.basename(dir) }))
            };
        });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    return { client, server, elicitations, state };
}

const workspace = path.join(base, "project");
fs.mkdirSync(workspace, { recursive: true });
let confirmations = 0;

// variables.write: the plan and the confirmation response come from the real WriteAuthorization, composed
// the way WriteExecution.writeAgentVariables answers ({ ...authorization.response, ...consistency }).
const firmware = { path: path.join(workspace, "app.elf"), sha256: "cd".repeat(32) };
const writeAuthorization = new WriteAuthorization(memoryStorage(), { createId: () => `write-${++confirmations}` });
function writePlan(values) {
    return {
        elfResult: { elf: firmware },
        connection: writeConnectionIdentity({
            probe: "interface/stlink.cfg",
            target: "target/stm32f4x.cfg",
            transport: "swd",
            probeSerial: "0001A",
            openocd: "openocd"
        }),
        items: values.map((request, index) => {
            const bytes = encodeValue(request.value, "f32");
            return {
                requestedName: request.name,
                name: request.name,
                address: 0x20000000 + index * 4,
                type: "f32",
                size: 4,
                bytes,
                value: decodeValue(bytes, "f32"),
                valueText: decodeValueText(bytes, "f32")
            };
        })
    };
}
async function writeHandler(params) {
    const plan = writePlan(params.values);
    const consistency = { firmwareConsistency: new FirmwareRecord(null).check(firmware) };
    const authorization = writeAuthorization.authorize(plan, {
        confirmationId: params.confirmationId,
        remember: params.remember
    });
    if (!authorization.authorized) return { ...authorization.response, ...consistency };
    const permission = authorization.remember
        ? { mode: "workspace", ...(await writeAuthorization.trustWorkspace(plan)), remembered: true }
        : { mode: authorization.mode, trusted: writeAuthorization.isTrusted(plan) };
    return {
        source: "active-sampling",
        elf: firmware,
        results: plan.items.map((item) => ({ name: item.requestedName, written: item.value, verified: true })),
        halted: false,
        ...consistency,
        permission
    };
}

// peripherals.write: the real SvdPeripheralService plans, confirms and verifies against a paused fake target.
const svdPath = path.join(workspace, "device.svd");
const SVD = `<?xml version="1.0"?>
<device><name>TEST</name><size>32</size><peripherals><peripheral><name>GPIOA</name>
<baseAddress>0x40020000</baseAddress><registers><register><name>ODR</name><addressOffset>0x14</addressOffset>
<access>read-write</access><fields><field><name>ODR5</name><bitOffset>5</bitOffset><bitWidth>1</bitWidth></field>
</fields></register></registers></peripheral></peripherals></device>`;
fs.writeFileSync(svdPath, SVD);
const registers = new Map([[0x40020014, Buffer.from([0x01, 0, 0, 0])]]);
const peripherals = new SvdPeripheralService({
    loadBoundSvd: async () => ({ path: svdPath }),
    authorization: new PeripheralWriteAuthorization({ createId: () => `p-${++confirmations}` }),
    debugBridge: {
        activeSession: { id: "debug-1" },
        assertPausedAccess() {},
        agentStatus: () => ({ state: "paused", epoch: 3, session: { id: "debug-1" } }),
        readPausedMemory: async (address, count) =>
            Uint8Array.from((registers.get(address) || Buffer.alloc(count)).subarray(0, count)),
        writePausedMemory: async (address, bytes) => {
            registers.set(address, Buffer.from(bytes));
            return { bytesWritten: bytes.length };
        }
    }
});

// flash.authorize/execute/verify: the real AgentFlashService with OpenOCD and the probe replaced.
const elfFile = path.join(workspace, "app.elf");
fs.writeFileSync(elfFile, minimalElf());
const elfDigest = sha256(fs.readFileSync(elfFile));
const flashRuns = [];
const flash = new AgentFlashService({
    getConfig: () => ({ openocdPath: process.execPath }),
    coordinator: new ProbeCoordinator(),
    authorization: new FlashAuthorization({
        storage: memoryStorage(),
        createId: () => `flash-confirm-${++confirmations}`
    }),
    isDebugActive: () => false,
    resolveLaunch: (executable) => ({ executable }),
    check: async () => ({ compatible: true, version: "test" }),
    prepare: async (request) => ({ ...request, probeSerial: "0001A" }),
    run: async (options) => {
        flashRuns.push(options);
        // Programming also verifies; only flash.verify reports through the EP_VERIFY marker.
        const verify = options.buildCommands().join("\n").includes("EP_VERIFY");
        if (verify) options.onLine("EP_VERIFY OK");
        return {
            exitCode: 0,
            openocdTail: [verify ? "EP_VERIFY OK" : "** Programming Finished **"],
            commands: options.buildCommands()
        };
    }
});

// cubemx.*: the real CubeMxService on a workspace project; only the CubeMX process is replaced.
const IOC = [
    "Mcu.Name=STM32F407VGTx",
    "MxCube.Version=6.12.0",
    "ProjectManager.ProjectName=demo",
    "ProjectManager.TargetToolchain=CMake",
    "ProjectManager.KeepUserCode=true",
    "ProjectManager.UnderRoot=true",
    "USART2.BaudRate=9600",
    ""
].join("\n");
const cubeProject = path.join(workspace, "cube");
const ioc = path.join(cubeProject, "demo.ioc");
fs.mkdirSync(cubeProject, { recursive: true });
fs.writeFileSync(ioc, IOC);
fs.writeFileSync(path.join(cubeProject, "main.c"), "baud=9600;\n");
fs.writeFileSync(path.join(cubeProject, "app.c"), "business code\n");
let cubeGate = null;
const cube = new CubeMxService({
    platform: "win32",
    storage: memoryStorage(),
    storageDir: path.join(base, "cubemx-storage"),
    stagingDir: path.join(base, "cubemx-stage"),
    config: () => ({ iocPath: ioc }),
    roots: () => [workspace],
    installation: async () => ({ executable: "STM32CubeMX.exe", version: "6.12.0" }),
    run: async (_tool, directory, name, options) => {
        if (cubeGate) await cubeGate(options.signal);
        const values = parseIoc(await fs.promises.readFile(path.join(directory, name), "utf8"));
        await fs.promises.writeFile(path.join(directory, "main.c"), `baud=${values["USART2.BaudRate"]};\n`);
        return { log: "generated" };
    }
});
// Candidates live in the workspace but outside the generated project directory.
const candidates = path.join(workspace, "candidates");
fs.mkdirSync(candidates, { recursive: true });
const candidate = (baud) => {
    const file = path.join(candidates, `candidate-${baud}.ioc`);
    fs.writeFileSync(file, IOC.replace("USART2.BaudRate=9600", `USART2.BaudRate=${baud}`));
    return file;
};
const currentBaud = () => parseIoc(fs.readFileSync(ioc, "utf8"))["USART2.BaudRate"];

// debug.inspect: the real AgentDebugInspection over a paused native session.
const dapCalls = [];
const debugBridge = new DebugSessionBridge({ trackSessions: false });
debugBridge.sessions.set("core-0", {
    id: "core-0",
    type: "emberprobe",
    async customRequest(command, params) {
        dapCalls.push({ command, params });
        if (command === "threads") return { body: { threads: [{ id: 7, name: "Worker" }] } };
        if (command === "stackTrace") return { stackFrames: [{ id: 0, name: "app_main", line: 42 }], totalFrames: 1 };
        if (command === "scopes") return { scopes: [{ name: "Locals", variablesReference: 10, expensive: false }] };
        if (command === "variables")
            return { variables: [{ name: "count", type: "int", value: "3", variablesReference: 0 }] };
        throw new Error(`Unexpected DAP command ${command}`);
    }
});
debugBridge.paused = true;
debugBridge.stopEpoch = 1;
const inspection = new AgentDebugInspection(debugBridge);

(async () => {
    let progressGate;
    let svdDownloadAborted = false;
    const bridge = await startBridge(workspace, {
        "context.get": () => ({ target: "sim" }),
        "config.get": () => ({ workspace }),
        "workspace.status": async (params = {}) => {
            const sections = params.sections || ["overview"];
            const out = { stateVersion: { configRev: 0, elfSha256: null, backendGeneration: 0, debugStopEpoch: 0 } };
            if (sections.includes("overview")) out.overview = { workspace };
            if (sections.includes("config")) out.config = { workspace };
            if (sections.includes("debug")) {
                await progressGate?.promise;
                out.debug = { state: "paused" };
            }
            return out;
        },
        "rtt.start": () => {
            throw Object.assign(new Error("No probe connected for RTT"), { code: "PROBE_NOT_CONNECTED" });
        },
        "deployment.plan": ({ profile, scope }) => ({ offline: true, profile, scope }),
        "svd.download": (_params, _calls, context) =>
            new Promise((resolve) =>
                context.onAbort(() => {
                    svdDownloadAborted = true;
                    resolve({ state: "cancelled" });
                })
            ),
        "variables.write": writeHandler,
        "peripherals.write": (params) => peripherals.write(params),
        "debug.status": () => ({ state: "paused" }),
        "debug.inspect": (params) => inspection.inspect(params),
        "cubemx.candidate": (params) => cube.generateCandidate(params),
        "cubemx.prepare": (params) => cube.prepare(params),
        "cubemx.execute": (params, _calls, context) => {
            const controller = new AbortController();
            context.onAbort(() => controller.abort());
            return cube.execute(params, controller.signal);
        },
        "cubemx.start": (params) => cube.start(params),
        "cubemx.cancel": (params) => cube.cancel(params),
        "flash.authorize": (params) => flash.authorize(params),
        "flash.execute": (params) => flash.execute(params),
        "flash.verify": (params) => flash.execute(params, true)
    });
    const other = await startBridge(path.join(base, "other"), {
        "context.get": () => ({ target: "other" }),
        "config.get": () => ({ workspace: "other" }),
        "workspace.status": (params = {}) => {
            const sections = params.sections || ["overview"];
            const out = { stateVersion: { configRev: 0, elfSha256: null, backendGeneration: 0, debugStopEpoch: 0 } };
            if (sections.includes("overview")) out.overview = { workspace: "other" };
            if (sections.includes("config")) out.config = { workspace: "other" };
            return out;
        }
    });
    const callsSince = (before) => bridge.calls.slice(before).map((call) => call.method);
    try {
        await require("./helpers/mcp-project")({ base, connect, startBridge, IOC, elfFile, sha256 });
        await scenario(
            "Deep CubeMX bindings survive fresh listings and clear without leaking between windows",
            async () => {
                const root = path.join(base, "other");
                const deep = path.join(root, "boards", "F4", "app.ioc");
                fs.mkdirSync(path.dirname(deep), { recursive: true });
                fs.writeFileSync(deep, "");
                const env = { EMBERPROBE_WORKSPACE: root };
                const { client } = await connect({
                    env,
                    factory: (opts) => createServer({ ...opts, call: async () => ({ ok: true }) })
                });
                const count = async () => (await client.listTools()).tools.length;
                try {
                    assert.equal(await count(), 35);
                    await client.callTool({ name: "workspace_config", arguments: { iocPath: deep } });
                    assert.equal(await count(), 40);
                    assert.ok(!(await client.callTool({ name: "cubemx_inspect", arguments: {} })).isError);
                    await client.callTool({ name: "workspace_config", arguments: { iocPath: "" } });
                    assert.equal(await count(), 35);
                } finally {
                    await client.close();
                }
                other.service.hasCubeMxProvider = () => true;
                await other.service.refreshDiscovery();
                const fresh = await connect({ env });
                try {
                    assert.equal((await fresh.client.listTools()).tools.length, 40);
                    other.service.hasCubeMxProvider = () => false;
                    await other.service.refreshDiscovery();
                    assert.equal((await fresh.client.listTools()).tools.length, 35);
                } finally {
                    await fresh.client.close();
                }
            }
        );
        await scenario("Continue a batch on the same MCP tool without another Bridge request", async () => {
            let calls = 0;
            const results = Array.from({ length: 64 }, (_, index) =>
                index === 63 ? { index, error: { code: "FAIL", message: "last" } } : { index, data: "x".repeat(3000) }
            );
            const { client } = await connect({
                env: { EMBERPROBE_MCP_TOOLSETS: "all" },
                factory: (opts) =>
                    createServer({
                        ...opts,
                        call: async () => {
                            calls++;
                            return { status: "partial", succeeded: 63, failed: 1, failedIndices: [63], results };
                        }
                    })
            });
            try {
                const call = (args, name = "cubemx_query") => client.callTool({ name, arguments: args });
                const first = await call({ operations: [{ command: "pinout pin" }] });
                const { resultCursor } = first.structuredContent;
                assert.ok(resultCursor);
                assert.equal(
                    (await call({ resultCursor }, "rtos_snapshot")).structuredContent.error.code,
                    "RESULT_CURSOR_STALE"
                );
                assert.equal((await call({ resultCursor, full: true })).structuredContent.error.code, "INVALID_PARAMS");
                const seen = [];
                let reply = first;
                while (reply) {
                    const page = JSON.parse(reply.content[0].text);
                    assert.deepEqual(page, reply.structuredContent);
                    assert.equal(page.failureReasons[0].message, "last");
                    seen.push(...page.results);
                    reply = page.resultCursor ? await call({ resultCursor: page.resultCursor }) : null;
                }
                assert.deepEqual(seen, results);
                assert.equal(calls, 1);
            } finally {
                await client.close();
            }
        });
        await scenario(
            "Read complete nested ELF and workspace lists with identical text and structured pages",
            async () => {
                const items = Array.from({ length: 420 }, (_, i) => ({ name: "x".repeat(96) + i, address: i }));
                for (const [name, value, extract] of [
                    [
                        "elf_analyze",
                        { flash: { sections: items }, ram: { sections: items }, regions: [{ sections: items }] },
                        (p) => [p.flash.sections, p.ram.sections, p.regions[0].sectionRefs]
                    ],
                    [
                        "workspace_status",
                        { watch: { sidebar: items }, config: { targets: items } },
                        (p) => [p.watch.sidebar, p.config.targets]
                    ]
                ]) {
                    let calls = 0;
                    const { client } = await connect({
                        factory: (opts) =>
                            createServer({
                                ...opts,
                                call: async () => {
                                    calls++;
                                    return value;
                                }
                            })
                    });
                    try {
                        const expected = extract(require("../src/mcp/projections").project(name, value));
                        const collected = expected.map(() => []);
                        let cursor;
                        do {
                            const reply = await client.callTool({
                                name,
                                arguments: cursor ? { resultCursor: cursor } : {}
                            });
                            const page = reply.structuredContent;
                            assert.ok(!page.resultTooLarge && !reply.isError);
                            assert.deepStrictEqual(JSON.parse(reply.content[0].text), page);
                            assert.ok(Buffer.byteLength(reply.content[0].text) <= 24000);
                            extract(page).forEach((rows, i) => collected[i].push(...rows));
                            cursor = page.resultCursor;
                        } while (cursor);
                        assert.equal(calls, 1);
                        assert.deepStrictEqual(collected, expected);
                    } finally {
                        await client.close();
                    }
                }
            }
        );
        await scenario("Check paused session identity and epochs before serving a cached debug page", async () => {
            const status = { paused: true, session: { id: "s" }, epoch: 2, inspectionEpoch: 3 };
            const { client } = await connect({
                factory: (opts) =>
                    createServer({
                        ...opts,
                        call: async (_via, _target, method) => {
                            if (method === "debug.status") return status;
                            if (method === "peripherals.read")
                                return {
                                    sessionId: "s",
                                    stopEpoch: 2,
                                    inspectionEpoch: 3,
                                    registers: Array(64).fill({ fields: ["x".repeat(800)] })
                                };
                            assert.equal(method, "rtos.snapshot");
                            return {
                                sessionId: "s",
                                stopEpoch: 2,
                                inspectionEpoch: 3,
                                tasks: Array(90).fill({ name: "t", stack: "x".repeat(800) })
                            };
                        }
                    })
            });
            try {
                const call = (args) => client.callTool({ name: "rtos_snapshot", arguments: args });
                const { resultCursor } = (await call({})).structuredContent;
                assert.ok(resultCursor);
                assert.ok((await call({ resultCursor })).structuredContent.tasks.length);
                const read = async (args) =>
                    (await client.callTool({ name: "peripherals_read", arguments: args })).structuredContent;
                const registers = await read({ targets: ["GPIO.MODER"] });
                assert.ok(registers.resultCursor);
                status.inspectionEpoch++;
                assert.equal(
                    (await read({ resultCursor: registers.resultCursor })).error.code,
                    "DEBUG_INSPECTION_STALE"
                );
                status.inspectionEpoch--;
                status.epoch++;
                assert.equal((await call({ resultCursor })).structuredContent.error.code, "DEBUG_INSPECTION_STALE");
            } finally {
                await client.close();
            }
        });
        await scenario("List default core+debug tools on non-CubeMX dir and expand on CubeMX workspace", async () => {
            const plain = await connect({ env: { EMBERPROBE_WORKSPACE: path.join(base, "other") } });
            try {
                const { tools } = await plain.client.listTools();
                const names = tools.map((tool) => tool.name);
                assert.strictEqual(names.length, 35);
                assert.ok(names.includes("variables_write") && names.includes("workspace_sync"));
                assert.ok(!names.some((name) => name.startsWith("cubemx_")));
                const write = tools.find((tool) => tool.name === "variables_write");
                assert.strictEqual(write.annotations.destructiveHint, true);
                assert.strictEqual(write.annotations.readOnlyHint, false);
                assert.ok(plain.client.getInstructions().includes("Never guess"));
            } finally {
                await plain.client.close();
            }
            const cubeClient = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
            try {
                const names = (await cubeClient.client.listTools()).tools.map((tool) => tool.name);
                assert.strictEqual(names.length, 40);
                assert.ok(names.includes("cubemx_generate"));
            } finally {
                await cubeClient.client.close();
            }
        });

        await scenario("Activate cubemx toolset on demand and honor EMBERPROBE_MCP_TOOLSETS overrides", async () => {
            const allTools = require("../src/mcp/tools").TOOLS;
            const allPrompts = require("../src/mcp/prompts").PROMPTS;
            const otherDir = path.join(base, "other");
            const { client: plainClient } = await connect({ env: { EMBERPROBE_WORKSPACE: otherDir } });
            try {
                assert.deepStrictEqual(
                    (await plainClient.listTools()).tools.map((t) => t.name),
                    allTools.filter((t) => t.toolset !== "cubemx").map((t) => t.name)
                );
                assert.deepStrictEqual(
                    (await plainClient.listPrompts()).prompts.map((p) => p.name),
                    allPrompts.filter((p) => p.toolset !== "cubemx").map((p) => p.name)
                );
                const disabled = await plainClient.callTool({ name: "cubemx_inspect", arguments: {} });
                assert.strictEqual(disabled.isError, true);
                assert.strictEqual(disabled.structuredContent.error.code, "TOOLSET_DISABLED");
            } finally {
                await plainClient.close();
            }
            const { client: explicitCore } = await connect({
                env: { EMBERPROBE_WORKSPACE: workspace, EMBERPROBE_MCP_TOOLSETS: "core" }
            });
            try {
                assert.deepStrictEqual(
                    (await explicitCore.listTools()).tools.map((t) => t.name),
                    allTools.filter((t) => t.toolset === "core").map((t) => t.name)
                );
                const deniedDebug = await explicitCore.callTool({
                    name: "debug_control",
                    arguments: { action: "pause" }
                });
                assert.strictEqual(deniedDebug.isError, true);
                assert.strictEqual(deniedDebug.structuredContent.error.code, "TOOLSET_DISABLED");
            } finally {
                await explicitCore.close();
            }
            const { client: explicitAll } = await connect({
                env: { EMBERPROBE_WORKSPACE: otherDir, EMBERPROBE_MCP_TOOLSETS: "all" }
            });
            try {
                assert.deepStrictEqual(
                    (await explicitAll.listTools()).tools.map((t) => t.name),
                    allTools.map((t) => t.name)
                );
                assert.deepStrictEqual(
                    (await explicitAll.listPrompts()).prompts.map((p) => p.name),
                    allPrompts.map((p) => p.name)
                );
            } finally {
                await explicitAll.close();
            }
        });

        await scenario("Call the Bridge as the MCP channel and resolve the workspace from roots", async () => {
            const { client, state } = await connect({ roots: [workspace] });
            const first = await client.callTool({ name: "workspace_status", arguments: {} });
            assert.strictEqual(first.structuredContent.overview.workspace, workspace);
            assert.deepStrictEqual(bridge.metas.at(-1), { channel: "mcp", client: "test-client/9.9.9" });
            assert.strictEqual((await client.listTools()).tools.length, 40);
            state.roots = [path.join(base, "other")];
            await client.sendRootsListChanged();
            await waitFor(() => state.rootCalls > 1);
            const second = await client.callTool({ name: "workspace_status", arguments: {} });
            assert.strictEqual(second.structuredContent.overview.workspace, "other", "roots changes re-locate");
            assert.strictEqual(
                (await client.listTools()).tools.length,
                35,
                "cubemx tools hide when leaving CubeMX root"
            );
            await client.close();
        });

        await scenario("Resolve all roots, reject ambiguous projects and pin a window from outside", async () => {
            const otherDir = path.join(base, "other");
            for (const [settings, expected] of [
                [{ roots: [base, workspace] }, workspace],
                [{ roots: [workspace, otherDir] }, "BRIDGE_AMBIGUOUS"],
                [{ env: { EMBERPROBE_BRIDGE_INSTANCE: bridge.service.instanceId() } }, workspace],
                [
                    {
                        env: { EMBERPROBE_BRIDGE_INSTANCE: bridge.service.instanceId(), EMBERPROBE_WORKSPACE: otherDir }
                    },
                    "BRIDGE_AMBIGUOUS"
                ]
            ]) {
                const { client } = await connect(settings);
                try {
                    const r = (await client.callTool({ name: "workspace_status", arguments: {} })).structuredContent;
                    assert.strictEqual(r.overview?.workspace || r.error?.code, expected);
                } finally {
                    await client.close();
                }
            }
        });

        await scenario("Select from unrelated cwd and isolate each client workspaceId binding", async () => {
            const { client } = await connect();
            const empty = await client.callTool({ name: "workspace_status", arguments: { workspaceId: "" } });
            assert.equal(empty.structuredContent.error.code, "INVALID_PARAMS");
            const nested = await connect({ env: { EMBERPROBE_WORKSPACE: cubeProject } });
            try {
                const windows = await nested.client.callTool({ name: "workspace_list", arguments: {} });
                assert.deepEqual(
                    windows.structuredContent.workspaces.map((w) => w.name),
                    ["project"]
                );
                const status = await nested.client.callTool({ name: "workspace_status", arguments: {} });
                assert.equal(status.structuredContent.overview.workspace, workspace);
            } finally {
                await nested.client.close();
            }
            const list = await client.callTool({ name: "workspace_list", arguments: {} });
            const project = list.structuredContent.workspaces.find((w) => w.name === "project");
            assert.ok(project && !JSON.stringify(project).includes("token"));
            const second = list.structuredContent.workspaces.find((w) => w.name === "other");
            assert.ok(project.workspaceId && second.workspaceId);
            const r = await client.callTool({
                name: "workspace_status",
                arguments: { workspaceId: project.workspaceId }
            });
            assert.strictEqual(r.structuredContent.overview.workspace, workspace);
            assert.strictEqual(bridge.calls.at(-1).params._expectedSelection, undefined);
            const ids = [project.workspaceId, second.workspaceId, project.workspaceId, second.workspaceId];
            const replies = await Promise.all(
                ids.map((id) => client.callTool({ name: "workspace_status", arguments: { workspaceId: id } }))
            );
            assert.deepStrictEqual(
                replies.map((reply) => reply.structuredContent.overview.workspace),
                [workspace, "other", workspace, "other"]
            );
            const another = await connect();
            const bad = await another.client.callTool({
                name: "workspace_status",
                arguments: { workspaceId: project.workspaceId }
            });
            assert.strictEqual(bad.structuredContent.error.code, "CONTEXT_STALE");
            await another.client.close();
            await client.close();
        });

        await scenario(
            "Apply typed settings, enforce host approval, and honor fullAccess with zero dialogs",
            async () => {
                const { store, vscode, temp, dispose } = createFixture();
                let dialogCount = 0;
                let decision = (_approve) => undefined;
                let fullAccessEnabled = false;
                store.fullAccess = () => fullAccessEnabled;
                vscode.window = {
                    async showWarningMessage(_title, options, approve) {
                        if (fullAccessEnabled) assert.fail("fullAccess must never open a settings approval dialog");
                        dialogCount++;
                        assert.strictEqual(options.modal, true);
                        return decision(approve);
                    }
                };
                const settingsBridge = await startBridge(temp, {
                    "workspace.status": () => ({
                        config: store.snapshot(),
                        stateVersion: {
                            configRev: store.revision,
                            elfSha256: null,
                            backendGeneration: 0,
                            debugStopEpoch: 0
                        }
                    }),
                    "workspace.config": async (params, _calls, context) => {
                        const values = { ...(params.settings || {}) };
                        for (const key of [
                            "elf",
                            "mcu",
                            "debugger",
                            "svd",
                            "iocPath",
                            "adapterSpeedKhz",
                            "transport"
                        ]) {
                            if (params[key] !== undefined) values[key] = params[key];
                        }
                        const config = await store.update(values, context);
                        return {
                            updated: Object.keys(values),
                            config,
                            stateVersion: {
                                configRev: store.revision,
                                elfSha256: null,
                                backendGeneration: 0,
                                debugStopEpoch: 0
                            }
                        };
                    }
                });
                const { client, elicitations } = await connect({
                    env: { EMBERPROBE_WORKSPACE: temp },
                    elicitation: true,
                    answer: () => assert.fail("settings updates never trigger MCP elicitation")
                });
                try {
                    const set = (settings) => client.callTool({ name: "workspace_config", arguments: { settings } });
                    const updated = await set({
                        "rtt.timestamps": true,
                        "rtt.channels": [{ index: 2, format: "hex" }]
                    });
                    assert.strictEqual(updated.structuredContent.config["rtt.timestamps"], true);
                    assert.strictEqual(dialogCount, 0);
                    assert.strictEqual(
                        (await set({ openocdPath: "" })).structuredContent.error.code,
                        "CONFIRMATION_DENIED"
                    );
                    assert.strictEqual(store.snapshot().openocdPath, "openocd");
                    decision = (approve) => approve;
                    assert.strictEqual((await set({ openocdPath: "" })).structuredContent.config.openocdPath, "");
                    assert.strictEqual(dialogCount, 2);
                    // Under fullAccess, updating sensitive paths requires zero dialogs and zero elicitations.
                    fullAccessEnabled = true;
                    const autoAllowed = await set({ openocdPath: "openocd", cubemx2Path: "/opt/cubemx2" });
                    assert.strictEqual(autoAllowed.isError, undefined);
                    assert.strictEqual(autoAllowed.structuredContent.config.cubemx2Path, "/opt/cubemx2");
                    assert.strictEqual(dialogCount, 2);
                    assert.deepStrictEqual(elicitations, [], "MCP cannot answer a settings dialog");
                    const snapshot = await client.callTool({
                        name: "workspace_status",
                        arguments: { sections: ["config"] }
                    });
                    assert.deepStrictEqual(snapshot.structuredContent.config["rtt.channels"], [
                        { index: 2, format: "hex" }
                    ]);
                } finally {
                    await client.close();
                    await settingsBridge.service.stop();
                    dispose();
                }
            }
        );

        await scenario("Fall back to the working directory and honor EMBERPROBE_WORKSPACE", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: path.join(workspace, "src") } });
            assert.strictEqual(
                (await client.callTool({ name: "workspace_status", arguments: {} })).structuredContent.overview
                    .workspace,
                workspace
            );
            await client.close();
            const fallback = await connect();
            const missing = await fallback.client.callTool({ name: "workspace_status", arguments: {} });
            assert.strictEqual(missing.isError, true);
            assert.strictEqual(missing.structuredContent.ok, false);
            assert.strictEqual(missing.structuredContent.tool, "workspace_status");
            assert.strictEqual(missing.structuredContent.action, "workspace.status");
            assert.strictEqual(missing.structuredContent.error.code, "BRIDGE_UNAVAILABLE");
            assert.ok(missing.structuredContent.error.hint);
            assert.strictEqual(missing.structuredContent.type, undefined);
            await fallback.client.close();
        });

        await scenario("Launch harness-native configurations over stdio without roots", async () => {
            const launcher = path.join(base, "external-client-launcher.js");
            fs.writeFileSync(launcher, launcherSource(require.resolve("../src/mcp/server")));
            const spec = {
                command: process.execPath,
                args: [launcher],
                env: {
                    ELECTRON_RUN_AS_NODE: "1",
                    EMBERPROBE_BRIDGE_REGISTRY: process.env.EMBERPROBE_BRIDGE_REGISTRY
                }
            };
            await Promise.all(
                ["claude", "gemini", "opencode", "antigravity", "dsh", "json"].map(async (name) => {
                    const snippet = configSnippet(name, spec);
                    const native =
                        name === "dsh"
                            ? YAML.parse(snippet)[0].insert[0].config
                            : name === "opencode"
                              ? JSON.parse(snippet).mcp.emberprobe
                              : JSON.parse(snippet).mcpServers.emberprobe;
                    const config =
                        name === "opencode"
                            ? { command: native.command[0], args: native.command.slice(1), env: native.environment }
                            : native;
                    assert.strictEqual(
                        config.env?.EMBERPROBE_WORKSPACE,
                        undefined,
                        "the entry stays workspace-neutral"
                    );
                    const client = new Client({ name: `test-${name}`, version: "1.0.0" }, { capabilities: {} });
                    const transport = new StdioClientTransport({
                        command: config.command,
                        args: config.args,
                        env: config.env,
                        cwd: workspace
                    });
                    try {
                        await client.connect(transport);
                        const tools = await client.listTools();
                        assert.ok(tools.tools.some((tool) => tool.name === "workspace_status"));
                        assert.deepStrictEqual(
                            tools.tools.map((tool) => tool.name),
                            require("../src/mcp/tools").TOOLS.map((tool) => tool.name),
                            "CubeMX workspace activates all 40 tools over stdio"
                        );
                        const result = await client.callTool({ name: "workspace_status", arguments: {} });
                        assert.ok(!result.isError, JSON.stringify(result));
                        assert.strictEqual(result.structuredContent.overview.workspace, workspace);
                    } finally {
                        await client.close();
                        await transport.close();
                    }
                })
            );
        });

        await scenario("Execute a variable write only after the user approves its items", async () => {
            const { client, elicitations } = await connect({
                elicitation: true,
                env: { EMBERPROBE_WORKSPACE: workspace },
                answer: { action: "accept", content: { decision: "once" } }
            });
            const before = bridge.calls.length;
            const result = await client.callTool({
                name: "variables_write",
                arguments: { values: [{ name: "kp", value: 0.5 }] }
            });
            assert.ok(!result.isError);
            assert.deepStrictEqual(result.structuredContent.results, [{ name: "kp", written: 0.5, verified: true }]);
            assert.deepStrictEqual(result.structuredContent.permission, { mode: "once", trusted: false });
            const writes = bridge.calls.slice(before);
            assert.strictEqual(writes.length, 2);
            assert.strictEqual(writes[0].params.confirmationId, undefined);
            assert.match(writes[1].params.confirmationId, /^write-\d+$/);
            assert.ok(!JSON.stringify(result).includes("write-"), "the confirmation ID never reaches the agent");
            const schema = elicitations[0].requestedSchema.properties.decision;
            assert.deepStrictEqual(schema.enum, ["once", "workspace", "deny"]);
            assert.strictEqual(schema.default, "deny");
            const message = elicitations[0].message;
            assert.ok(message.includes(`ELF: ${firmware.path}`), message);
            assert.ok(message.includes(`ELF SHA-256: ${firmware.sha256}`), message);
            assert.ok(message.includes("Connection: target/stm32f4x.cfg via interface/stlink.cfg serial 0001A"));
            assert.ok(message.includes("Writes:\n  - kp @ 0x20000000 (f32): 0.5"), message);
            assert.ok(!message.includes("[object Object]"), message);
            await client.close();
        });

        await scenario("List every write in the approval message", async () => {
            const { client, elicitations } = await connect({
                elicitation: true,
                env: { EMBERPROBE_WORKSPACE: workspace },
                answer: { action: "decline" }
            });
            const values = Array.from({ length: 64 }, (_, index) => ({ name: `gain${index}`, value: index }));
            const result = await client.callTool({ name: "variables_write", arguments: { values } });
            assert.strictEqual(result.structuredContent.error.code, "CONFIRMATION_DENIED");
            const message = elicitations[0].message;
            for (let index = 0; index < 64; index++) {
                const address = `0x${(0x20000000 + index * 4).toString(16).toUpperCase()}`;
                assert.ok(message.includes(`  - gain${index} @ ${address} (f32): ${index}`), `gain${index}`);
            }
            assert.ok(!message.includes("more"), "no write is hidden behind a count");
            // Every requested field of a peripheral register is shown, however long the list.
            const fields = Array.from({ length: 32 }, (_, index) => ({ target: `GPIOA.ODR.ODR${index}`, value: 1 }));
            const summary = confirm.summary({
                question: "Write?",
                items: [
                    {
                        register: "GPIOA.ODR",
                        address: "0x40020014",
                        current: "0x0",
                        value: "0xffffffff",
                        requested: fields
                    }
                ]
            });
            assert.ok(summary.includes("GPIOA.ODR.ODR31 = 1]"), summary);
            // RTT input is shown whole, with control characters and the line ending made visible.
            const input = confirm.summary({
                question: "Send?",
                elf: { path: "app.elf", sha256: "abc" },
                rttInput: {
                    channel: 0,
                    downChannel: 1,
                    bytes: 1026,
                    sha256: "f00",
                    text: `${"x".repeat(300)}\x1b[2J${"y".repeat(718)}`,
                    lineEnding: "\r\n"
                }
            });
            assert.ok(input.includes("RTT channel: 0 (down 1)"), input);
            assert.ok(input.includes(`Text: "${"x".repeat(300)}\\u001b[2J${"y".repeat(718)}"`), input);
            assert.ok(input.includes('Line ending: "\\r\\n"'), input);
            assert.ok(input.includes("Size: 1026 bytes, SHA-256 f00"), input);
            const bytes = confirm.summary({ rttInput: { channel: 2, dataBase64: "AQI=", bytes: 2, sha256: "e" } });
            assert.ok(bytes.includes("Bytes (base64): AQI="), bytes);
            await client.close();
        });

        await scenario("Remember only when the user picks the workspace choice", async () => {
            const { client } = await connect({
                elicitation: true,
                env: { EMBERPROBE_WORKSPACE: workspace },
                answer: { action: "accept", content: { decision: "workspace" } }
            });
            const result = await client.callTool({
                name: "variables_write",
                arguments: { values: [{ name: "kp", value: 1 }] }
            });
            assert.strictEqual(result.structuredContent.permission.remembered, true);
            await writeAuthorization.reset();
            // With only once from the Bridge there is no workspace option
            const peripheral = await connect({
                elicitation: true,
                env: { EMBERPROBE_WORKSPACE: workspace },
                answer: (params) => {
                    assert.deepStrictEqual(params.requestedSchema.properties.decision.enum, ["once", "deny"]);
                    return { action: "accept", content: { decision: "workspace" } };
                }
            });
            const denied = await peripheral.client.callTool({
                name: "peripherals_write",
                arguments: { writes: [{ target: "GPIOA.ODR.ODR5", value: 1 }] }
            });
            assert.strictEqual(denied.structuredContent.error.code, "CONFIRMATION_DENIED", "unoffered choices deny");
            assert.deepStrictEqual([...registers.get(0x40020014)], [0x01, 0, 0, 0], "a denied write never runs");
            await client.close();
            await peripheral.client.close();
        });

        await scenario("Show the SVD, register and requested fields before a peripheral write", async () => {
            const { client, elicitations } = await connect({
                elicitation: true,
                env: { EMBERPROBE_WORKSPACE: workspace },
                answer: { action: "accept", content: { decision: "once" } }
            });
            const result = await client.callTool({
                name: "peripherals_write",
                arguments: { writes: [{ target: "GPIOA.ODR.ODR5", value: 1 }] }
            });
            assert.ok(!result.isError, JSON.stringify(result.structuredContent));
            assert.strictEqual(result.structuredContent.results[0].readBack, "0x00000021");
            const message = elicitations[0].message;
            assert.ok(message.includes(`SVD: ${svdPath}`), message);
            assert.ok(message.includes(`SVD SHA-256: ${sha256(SVD)}`), message);
            assert.ok(
                message.includes("Writes:\n  - GPIOA.ODR @ 0x40020014: 0x00000001 → 0x00000021 [GPIOA.ODR.ODR5 = 1]"),
                message
            );
            assert.ok(!message.includes("[object Object]"), message);
            const { confirmationId } = bridge.calls.at(-1).params;
            assert.match(confirmationId, /^p-\d+$/);
            assert.ok(!JSON.stringify(result).includes(confirmationId), "the confirmation ID never reaches the agent");
            await client.close();
        });

        await scenario("End the operation when the user declines or cancels", async () => {
            for (const answer of [
                { action: "decline" },
                { action: "cancel" },
                { action: "accept", content: { decision: "deny" } }
            ]) {
                const { client } = await connect({
                    elicitation: true,
                    env: { EMBERPROBE_WORKSPACE: workspace },
                    answer
                });
                const before = bridge.calls.length;
                const result = await client.callTool({
                    name: "variables_write",
                    arguments: { values: [{ name: "kp", value: 2 }] }
                });
                assert.strictEqual(result.isError, true);
                assert.strictEqual(result.structuredContent.error.code, "CONFIRMATION_DENIED");
                assert.strictEqual(bridge.calls.length - before, 1, "no second write after a denial");
                await client.close();
            }
        });

        await scenario("Pass expired confirmations through without requesting a new one", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
            const before = bridge.calls.length;
            const result = await client.callTool({
                name: "variables_write",
                arguments: { values: [{ name: "kp", value: 3 }], confirmationId: "expired" }
            });
            assert.strictEqual(result.structuredContent.error.code, "WRITE_CONFIRMATION_INVALID");
            assert.strictEqual(bridge.calls.length - before, 1);
            await client.close();
        });

        await scenario("Return the plan for chat confirmation when elicitation is unavailable", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
            const plan = await client.callTool({
                name: "variables_write",
                arguments: { values: [{ name: "kp", value: 4 }] }
            });
            assert.ok(!plan.isError);
            assert.strictEqual(plan.structuredContent.confirmationRequired, true);
            assert.match(plan.structuredContent.confirmationId, /^write-/);
            assert.deepStrictEqual(plan.structuredContent.items, [
                { name: "kp", address: "0x20000000", type: "f32", value: 4 }
            ]);
            assert.ok(plan.structuredContent.nextStep.includes("explicit answer"));
            const done = await client.callTool({
                name: "variables_write",
                arguments: {
                    values: [{ name: "kp", value: 4 }],
                    confirmationId: plan.structuredContent.confirmationId,
                    remember: true
                }
            });
            assert.strictEqual(done.structuredContent.permission.remembered, true);
            await writeAuthorization.reset();
            await client.close();
        });

        await scenario("Report timeouts of state-changing calls as unknown results with unified envelope", async () => {
            const server = createServer({
                env: { EMBERPROBE_WORKSPACE: workspace },
                call: async (_channel, _workspace, method) => {
                    throw Object.assign(new Error("Agent Bridge request timed out"), {
                        code: "BRIDGE_TIMEOUT",
                        details: { method, timeoutMs: 20000, elapsedMs: 20001 }
                    });
                }
            });
            const client = new Client({ name: "timeout", version: "1" });
            const [a, b] = InMemoryTransport.createLinkedPair();
            await Promise.all([client.connect(a), server.connect(b)]);
            const result = await client.callTool({ name: "debug_control", arguments: { action: "pause" } });
            assert.strictEqual(result.structuredContent.ok, false);
            assert.strictEqual(result.structuredContent.tool, "debug_control");
            assert.strictEqual(result.structuredContent.action, "debug.control");
            assert.strictEqual(result.structuredContent.status, "unknown");
            assert.strictEqual(result.structuredContent.error.code, "BRIDGE_TIMEOUT");
            assert.strictEqual(result.structuredContent.error.details.resultUnknown, true);
            assert.strictEqual(result.structuredContent.error.retryable, false);
            assert.strictEqual(result.structuredContent.nextActions, undefined);
            assert.strictEqual(result.structuredContent.error.suggestedActions, undefined);
            // Hint points at MCP tools rather than CLI arguments.
            assert.ok(
                result.structuredContent.error.hint.includes("workspace_status") &&
                    !result.structuredContent.error.hint.includes("--status")
            );
            await client.close();
        });

        await scenario("Report exact executed action on multi-action tool failures", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
            const failed = await client.callTool({ name: "rtt_control", arguments: { action: "start" } });
            assert.strictEqual(failed.isError, true);
            assert.strictEqual(failed.structuredContent.ok, false);
            assert.strictEqual(failed.structuredContent.tool, "rtt_control");
            assert.strictEqual(failed.structuredContent.action, "rtt.start");
            assert.strictEqual(failed.structuredContent.operation, undefined);
            assert.strictEqual(failed.structuredContent.error.code, "PROBE_NOT_CONNECTED");
            assert.strictEqual(failed.structuredContent.error.category, "target_connection");
            assert.strictEqual(failed.structuredContent.error.message, "No probe connected for RTT");
            await client.close();
        });

        await scenario("Plan CubeMX generation with cubemx.prepare and ask before executing", async () => {
            const env = { EMBERPROBE_WORKSPACE: workspace };
            const { client, elicitations } = await connect({
                elicitation: true,
                env,
                answer: { action: "accept", content: { decision: "once" } }
            });
            const candidatePath = candidate(115200);
            // A prepare result never carries an ID the agent could use to skip the user's approval.
            const prepared = await client.callTool({ name: "cubemx_prepare", arguments: { candidatePath } });
            assert.ok(!prepared.isError, JSON.stringify(prepared.structuredContent));
            assert.strictEqual(prepared.structuredContent.confirmationRequired, true);
            assert.strictEqual(prepared.structuredContent.confirmationId, undefined);
            assert.ok(prepared.structuredContent.nextStep.includes("cubemx_generate"));
            assert.strictEqual(prepared.structuredContent.changes[0].requested, "115200");

            const before = bridge.calls.length;
            const result = await client.callTool({ name: "cubemx_generate", arguments: { candidatePath } });
            assert.ok(!result.isError, JSON.stringify(result.structuredContent));
            assert.strictEqual(result.structuredContent.generated, true);
            assert.deepStrictEqual(callsSince(before), ["cubemx.prepare", "cubemx.execute"]);
            const [plan, execution] = bridge.calls.slice(before);
            assert.strictEqual(plan.params.candidateHash, sha256(fs.readFileSync(candidatePath)));
            assert.ok(execution.params.confirmationId, "execution consumes the prepared confirmation");
            assert.ok(!JSON.stringify(result).includes(execution.params.confirmationId));
            assert.strictEqual(currentBaud(), "115200");
            assert.strictEqual(fs.readFileSync(path.join(cubeProject, "main.c"), "utf8"), "baud=115200;\n");
            const message = elicitations[0].message;
            assert.deepStrictEqual(elicitations[0].requestedSchema.properties.decision.enum, [
                "once",
                "workspace",
                "deny"
            ]);
            assert.ok(message.includes(`CubeMX .ioc: ${ioc}`), message);
            assert.ok(message.includes(`Candidate .ioc: ${candidatePath}`), message);
            assert.ok(message.includes("STM32CubeMX: STM32CubeMX.exe (6.12.0)"), message);
            assert.ok(message.includes("Changes:\n  - USART2.BaudRate: 9600 → 115200"), message);
            assert.ok(!message.includes("[object Object]"), message);
            await client.close();
        });

        await scenario("Leave the .ioc untouched when the user declines CubeMX generation", async () => {
            const { client } = await connect({
                elicitation: true,
                env: { EMBERPROBE_WORKSPACE: workspace },
                answer: { action: "accept", content: { decision: "deny" } }
            });
            const before = bridge.calls.length;
            for (const wait of [true, false]) {
                const result = await client.callTool({
                    name: "cubemx_generate",
                    arguments: { wait, candidatePath: candidate(4800) }
                });
                assert.strictEqual(result.structuredContent.error.code, "CONFIRMATION_DENIED");
            }
            assert.deepStrictEqual(callsSince(before), ["cubemx.prepare", "cubemx.prepare"]);
            assert.strictEqual(currentBaud(), "115200");
            await client.close();
        });

        await scenario("Return the CubeMX plan for chat confirmation without elicitation", async () => {
            const { client } = await connect({
                env: { EMBERPROBE_WORKSPACE: workspace }
            });
            const candidatePath = candidate(57600);
            const before = bridge.calls.length;
            const pending = await client.callTool({ name: "cubemx_generate", arguments: { candidatePath } });
            assert.ok(!pending.isError, JSON.stringify(pending.structuredContent));
            assert.deepStrictEqual(callsSince(before), ["cubemx.prepare"]);
            const plan = pending.structuredContent;
            assert.strictEqual(plan.confirmationRequired, true);
            assert.ok(plan.confirmationId && plan.requestId && plan.nextStep.includes("explicit answer"));
            assert.strictEqual(plan.candidatePath, candidatePath);
            assert.strictEqual(plan.changes[0].requested, "57600");
            assert.strictEqual(currentBaud(), "115200", "nothing runs before the user answers");
            const done = await client.callTool({
                name: "cubemx_generate",
                arguments: { candidatePath, confirmationId: plan.confirmationId, requestId: plan.requestId }
            });
            assert.ok(!done.isError, JSON.stringify(done.structuredContent));
            assert.strictEqual(bridge.calls.at(-1).params.confirmationId, plan.confirmationId);
            assert.strictEqual(currentBaud(), "57600");
            await client.close();
        });

        await scenario("Resolve relative CubeMX paths against the workspace, not the server's cwd", async () => {
            // The client launched the server from `base`; the workspace is a different directory.
            const { client } = await connect({
                env: { EMBERPROBE_WORKSPACE: workspace }
            });
            const relative = path.join("candidates", "relative.ioc");
            const absolute = path.join(candidates, "relative.ioc");
            const written = await client.callTool({
                name: "cubemx_prepare",
                arguments: { outputPath: relative, changes: { "USART2.BaudRate": "230400" } }
            });
            assert.ok(!written.isError, JSON.stringify(written.structuredContent));
            assert.strictEqual(bridge.calls.at(-1).params.outputPath, absolute);
            assert.ok(fs.readFileSync(absolute, "utf8").includes("USART2.BaudRate=230400"));
            assert.ok(!fs.existsSync(path.join(base, relative)), "nothing is written under the server's cwd");
            assert.strictEqual(written.structuredContent.changes[0].requested, "230400");

            const prepared = await client.callTool({ name: "cubemx_prepare", arguments: { candidatePath: relative } });
            assert.ok(!prepared.isError, JSON.stringify(prepared.structuredContent));
            assert.strictEqual(bridge.calls.at(-1).params.candidatePath, absolute);
            assert.strictEqual(prepared.structuredContent.changes[0].requested, "230400");

            const before = bridge.calls.length;
            const pending = await client.callTool({ name: "cubemx_generate", arguments: { candidatePath: relative } });
            assert.ok(!pending.isError, JSON.stringify(pending.structuredContent));
            assert.deepStrictEqual(callsSince(before), ["cubemx.prepare"]);
            assert.strictEqual(bridge.calls.at(-1).params.candidateHash, sha256(fs.readFileSync(absolute)));
            assert.strictEqual(pending.structuredContent.candidatePath, absolute);
            assert.strictEqual(currentBaud(), "57600", "nothing runs before the user answers");
            await client.close();
        });

        await scenario("Generate without asking again under a remembered CubeMX permission", async () => {
            const decisions = ["workspace"];
            const { client, elicitations } = await connect({
                elicitation: true,
                env: { EMBERPROBE_WORKSPACE: workspace },
                answer: () => ({ action: "accept", content: { decision: decisions.shift() || "deny" } })
            });
            const remembered = await client.callTool({
                name: "cubemx_generate",
                arguments: { candidatePath: candidate(38400) }
            });
            assert.ok(!remembered.isError, JSON.stringify(remembered.structuredContent));
            assert.strictEqual(bridge.calls.at(-1).params.remember, true);
            const before = bridge.calls.length;
            const started = await client.callTool({
                name: "cubemx_generate",
                arguments: { wait: false, candidatePath: candidate(19200) }
            });
            assert.ok(!started.isError, JSON.stringify(started.structuredContent));
            assert.strictEqual(elicitations.length, 1, "a remembered permission skips the dialog");
            assert.deepStrictEqual(callsSince(before), ["cubemx.prepare", "cubemx.start"]);
            assert.strictEqual(bridge.calls.at(-1).params.confirmationId, undefined);
            await cube.activeExecutions.get(started.structuredContent.operationId);
            assert.strictEqual(currentBaud(), "19200");
            await client.close();
        });

        await scenario("Cancel only the synchronous generation request", async () => {
            const { client } = await connect({
                env: { EMBERPROBE_WORKSPACE: workspace }
            });
            let entered;
            const running = new Promise((resolve) => {
                entered = resolve;
            });
            cubeGate = (signal) =>
                new Promise((_resolve, reject) => {
                    entered();
                    signal.addEventListener("abort", () => reject(new Error("CubeMX cancelled")), { once: true });
                });
            const controller = new AbortController();
            const pending = client
                .callTool({ name: "cubemx_generate", arguments: { requestId: "r-1" } }, CallToolResultSchema, {
                    signal: controller.signal
                })
                .catch((error) => error);
            await running;
            controller.abort();
            await pending;
            await waitFor(() => cube.jobs.size === 0);
            cubeGate = null;
            assert.ok(!bridge.calls.some((call) => call.method === "cubemx.cancel"));
            await client.close();
        });

        await scenario("Cancel an official SVD download through the Bridge request", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
            const controller = new AbortController();
            const pending = client
                .callTool({ name: "svd_download", arguments: {} }, CallToolResultSchema, { signal: controller.signal })
                .catch((error) => error);
            try {
                await waitFor(() => bridge.calls.some((call) => call.method === "svd.download"));
                controller.abort();
                await pending;
                await waitFor(() => svdDownloadAborted);
            } finally {
                controller.abort();
                await client.close();
            }
        });

        await scenario("Inspect a paused session with the Bridge's string handles", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
            const stack = await client.callTool({
                name: "debug_inspect",
                arguments: { action: "stack", threadId: 7 }
            });
            assert.ok(!stack.isError, JSON.stringify(stack.structuredContent));
            const frame = stack.structuredContent.stackFrames[0].frame;
            assert.strictEqual(typeof frame, "string");
            const scopes = await client.callTool({ name: "debug_inspect", arguments: { action: "scopes", frame } });
            assert.ok(!scopes.isError, JSON.stringify(scopes.structuredContent));
            assert.strictEqual(dapCalls.at(-1).params.frameId, 0);
            const variables = await client.callTool({
                name: "debug_inspect",
                arguments: { action: "variables", reference: scopes.structuredContent.scopes[0].reference, count: 5 }
            });
            assert.ok(!variables.isError, JSON.stringify(variables.structuredContent));
            assert.deepStrictEqual(dapCalls.at(-1).params, {
                variablesReference: 10,
                start: 0,
                count: 5,
                filter: undefined
            });
            assert.strictEqual(variables.structuredContent.variables[0].value, "3");
            const before = bridge.calls.length;
            const numeric = await client.callTool({ name: "debug_inspect", arguments: { action: "scopes", frame: 0 } });
            assert.strictEqual(numeric.structuredContent.error.code, "INVALID_PARAMS", "DAP integers are not handles");
            assert.strictEqual(bridge.calls.length, before);
            await client.close();
        });

        await scenario("Send elapsed-time progress while waiting for the Bridge", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace }, progressIntervalMs: 20 });
            progressGate = Promise.withResolvers();
            const progress = [];
            const result = await client.callTool(
                { name: "workspace_status", arguments: { sections: ["debug"] } },
                CallToolResultSchema,
                {
                    onprogress: (value) => {
                        progress.push(value);
                        progressGate.resolve();
                    }
                }
            );
            assert.deepStrictEqual(result.structuredContent.debug, { state: "paused" });
            progressGate = null;
            assert.ok(progress.length >= 1, "at least one progress notification");
            await client.close();
        });

        await scenario("Serve workflow prompts for the MCP tool catalog", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
            const { prompts } = await client.listPrompts();
            assert.deepStrictEqual(
                prompts.map((prompt) => prompt.name),
                ["flash", "fault_triage", "variable_debug", "rtt_logging", "rtos_inspect", "cubemx_generate"]
            );
            const flashPrompt = await client.getPrompt({ name: "flash", arguments: { goal: "Flash build/app.elf" } });
            const text = flashPrompt.messages[0].content.text;
            assert.ok(text.startsWith("Task: Flash build/app.elf"));
            assert.ok(text.includes("`flash_program`") && text.includes("`flash_verify`"));
            assert.ok(
                (await client.getPrompt({ name: "cubemx_generate" })).messages[0].content.text.includes(
                    "cubemx_generate"
                )
            );
            await assert.rejects(client.getPrompt({ name: "missing_prompt" }), /Unknown prompt/);
            await client.close();
        });

        await scenario(
            "Offline deployment planning via flash_plan reaches only the selected workspace and requests no permission",
            async () => {
                const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
                try {
                    const before = bridge.calls.length;
                    const result = await client.callTool({
                        name: "flash_plan",
                        arguments: { profile: "internal-app", scope: "all" }
                    });
                    assert.deepStrictEqual(result.structuredContent, {
                        offline: true,
                        profile: "internal-app",
                        scope: "all"
                    });
                    assert.deepStrictEqual(callsSince(before), ["deployment.plan"]);
                } finally {
                    await client.close();
                }
            }
        );

        await scenario("Reject invalid arguments and unknown tools", async () => {
            const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
            const before = bridge.calls.length;
            const invalid = await client.callTool({ name: "debug_control", arguments: { action: "erase" } });
            assert.strictEqual(invalid.structuredContent.error.code, "INVALID_PARAMS");
            assert.strictEqual(invalid.structuredContent.tool, "debug_control");
            assert.strictEqual(invalid.structuredContent.stage, "validation");
            assert.strictEqual(bridge.calls.length, before);
            await assert.rejects(client.callTool({ name: "missing_tool", arguments: {} }), /Unknown tool/);
            await client.close();
        });

        await scenario("Run flash preflight, confirmation, compact success and fullAccess execution", async () => {
            const realPreflight = flashCommon.preflight;
            const plan = (file) => ({
                ready: true,
                workspace,
                elf: file,
                elfSha256: elfDigest,
                target: "target/stm32f4x.cfg",
                probe: "interface/stlink.cfg",
                openocd: process.execPath,
                transport: "swd",
                probeSerial: "0001A",
                adapterSpeedKhz: 0,
                sources: { probeSerial: "inventory" },
                notes: [],
                diagnostics: []
            });
            try {
                flashCommon.preflight = async (options, deps) => {
                    assert.strictEqual(typeof deps.call, "function", "preflight uses the MCP channel");
                    return options.elf === "not-ready"
                        ? { ...plan(elfFile), ready: false, notes: ["No probe"] }
                        : plan(options.elf || elfFile);
                };
                const decisions = ["once", "workspace", "once"];
                const { client, elicitations } = await connect({
                    elicitation: true,
                    env: { EMBERPROBE_WORKSPACE: workspace },
                    answer: () => ({ action: "accept", content: { decision: decisions.shift() || "deny" } })
                });
                const before = bridge.calls.length;
                const preview = await client.callTool({ name: "flash_plan", arguments: {} });
                assert.equal(preview.structuredContent.ready, true);
                assert.equal(elicitations.length, 0);
                const notReady = await client.callTool({ name: "flash_program", arguments: { elf: "not-ready" } });
                assert.strictEqual(notReady.isError, true);
                assert.strictEqual(notReady.structuredContent.ok, false);
                assert.strictEqual(notReady.structuredContent.type, undefined);
                assert.equal(notReady.structuredContent.stage, "preflight");
                assert.equal(notReady.structuredContent.error.details.preflight.ready, false);
                assert.strictEqual(bridge.calls.length, before, "no confirmation for a failed preflight");

                const programmed = await client.callTool({ name: "flash_program", arguments: {} });
                assert.ok(!programmed.isError, JSON.stringify(programmed.structuredContent));
                assert.strictEqual(programmed.structuredContent.verified, true);
                assert.strictEqual(
                    programmed.structuredContent.commands,
                    undefined,
                    "compact flash success omits raw Tcl commands"
                );
                assert.strictEqual(
                    programmed.structuredContent.lines,
                    undefined,
                    "compact flash success omits raw OpenOCD lines"
                );
                assert.strictEqual(
                    programmed.structuredContent.preflight,
                    undefined,
                    "compact flash success omits redundant preflight"
                );
                assert.strictEqual(programmed.structuredContent.target, "target/stm32f4x.cfg");
                const execute = bridge.calls.filter((call) => call.method === "flash.execute").at(-1);
                assert.match(execute.params.confirmationId, /^flash-confirm-\d+$/);
                assert.strictEqual(execute.params.probeSerial, undefined, "inventory serials are not overrides");
                assert.ok(!JSON.stringify(programmed).includes(execute.params.confirmationId));
                const message = elicitations[0].message;
                // The Bridge binds the confirmation to the normalized file identity, which is what the user sees.
                assert.ok(message.includes(`ELF: ${normalizeFileIdentity(elfFile)}`), message);
                assert.ok(message.includes(`ELF SHA-256: ${elfDigest}`), message);
                assert.ok(message.includes("Target: target/stm32f4x.cfg"), message);
                assert.ok(message.includes("Probe serial: 0001A"), message);
                assert.ok(!message.includes("[object Object]"), message);

                const remember = await client.callTool({ name: "flash_program", arguments: {} });
                assert.ok(!remember.isError, JSON.stringify(remember.structuredContent));
                assert.strictEqual(bridge.calls.at(-1).params.remember, true);
                const remembered = await client.callTool({ name: "flash_program", arguments: {} });
                assert.strictEqual(typeof remembered.structuredContent.authorization.trustedExpiresAt, "string");
                assert.strictEqual(bridge.calls.at(-1).params.confirmationId, undefined);
                assert.strictEqual(elicitations.length, 2, "a remembered permission skips the dialog");

                const verified = await client.callTool({ name: "flash_verify", arguments: {} });
                assert.strictEqual(verified.structuredContent.verified, true);
                const verify = bridge.calls.at(-1);
                assert.strictEqual(verify.method, "flash.verify");
                assert.strictEqual(verify.params.remember, undefined, "verification never remembers");
                assert.strictEqual(flashRuns.length, 4);
                flash.authorization.fullAccess = () => true;
                writeAuthorization.fullAccess = () => true;
                try {
                    const strictClient = await connect({
                        elicitation: true,
                        env: { EMBERPROBE_WORKSPACE: workspace },
                        answer: () => assert.fail("fullAccess must never trigger MCP elicitation")
                    });
                    try {
                        const noPromptVerify = await strictClient.client.callTool({
                            name: "flash_verify",
                            arguments: {}
                        });
                        assert.strictEqual(noPromptVerify.structuredContent.verified, true);
                        assert.strictEqual(noPromptVerify.structuredContent.permission.mode, "full");
                        const noPromptWrite = await strictClient.client.callTool({
                            name: "variables_write",
                            arguments: { values: [{ name: "kp", value: 1.5 }] }
                        });
                        assert.strictEqual(noPromptWrite.structuredContent.permission.mode, "full");
                        assert.strictEqual(strictClient.elicitations.length, 0);
                    } finally {
                        await strictClient.client.close();
                    }
                } finally {
                    flash.authorization.fullAccess = () => false;
                    writeAuthorization.fullAccess = () => false;
                }
                await client.close();
            } finally {
                flashCommon.preflight = realPreflight;
            }
        });

        await scenario(
            "Report offending property names on schema failure, preserve error stage, and reject mixed flash_plan args",
            async () => {
                const { client } = await connect({ env: { EMBERPROBE_WORKSPACE: workspace } });
                try {
                    const unknownProp = await client.callTool({
                        name: "chart_export_csv",
                        arguments: { maxPoints: 100 }
                    });
                    assert.strictEqual(unknownProp.isError, true);
                    assert.strictEqual(unknownProp.structuredContent.error.code, "INVALID_PARAMS");
                    assert.match(unknownProp.structuredContent.error.message, /maxPoints/);

                    const badEnum = await client.callTool({
                        name: "target_control",
                        arguments: { action: "erase" }
                    });
                    assert.strictEqual(badEnum.isError, true);
                    assert.match(badEnum.structuredContent.error.message, /"pause", "continue", "reset"/);

                    const mixedFlash = await client.callTool({
                        name: "flash_plan",
                        arguments: { profile: "app", elf: "build/app.elf" }
                    });
                    assert.strictEqual(mixedFlash.isError, true);
                    assert.strictEqual(mixedFlash.structuredContent.error.code, "INVALID_PARAMS");
                    assert.match(mixedFlash.structuredContent.error.message, /elf/);
                } finally {
                    await client.close();
                }
            }
        );
    } finally {
        await bridge.service.dispose();
        await other.service.dispose();
        fs.rmSync(base, { recursive: true, force: true });
    }
    console.log("MCP server tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
