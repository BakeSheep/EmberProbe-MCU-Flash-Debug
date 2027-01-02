"use strict";
// Drift checks between the 40-tool MCP catalog and Bridge routes, schema byte budgets,
// read-only/destructive annotation sources, schema strictness, and request/result mapping.
const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const { assertFields, throwsCode } = require("./helpers/assertions");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { AjvJsonSchemaValidator } = require("@modelcontextprotocol/sdk/validation/ajv-provider.js");

const tools = require("../src/mcp/tools");
const results = require("../src/mcp/results");

const { createAgentRoutes } = require("../src/services/agentRoutes");
const routes = Object.keys(createAgentRoutes({}, () => []));
const { INSTRUCTIONS } = require("../src/mcp/server");
const { READ_ONLY_METHODS, OBSERVATION_METHODS } = require("../src/agent/client");

const validator = new AjvJsonSchemaValidator();

(async () => {
    await scenario("MCP acceptance and user guides reference current tool names", () => {
        const names = new Set(tools.TOOLS.map((tool) => tool.name));
        for (const file of [
            "development/mcp-harness-acceptance",
            "guide/variables",
            "guide/settings",
            "guide/flash-debug"
        ]) {
            const doc = fs.readFileSync(path.join(__dirname, "..", "docs", file + ".md"), "utf8");
            for (const [, name] of doc.matchAll(
                /`((?:workspace|config|rtt|chart|variables|watch|sampling|cubemx|flash|probe|debug|peripherals)_[a-z_]+)`/g
            ))
                assert.ok(names.has(name), file + " references obsolete tool " + name);
        }
    });
    await scenario(
        "Map every tool to existing Bridge routes, every route to a tool, and stay within schema budgets",
        () => {
            assert.strictEqual(tools.TOOLS.length, 40, "MCP catalog exposes 40 tools total");
            const defaultTools = tools.TOOLS.filter((tool) => tool.toolset !== "cubemx");
            assert.strictEqual(defaultTools.length, 35, "default core+debug toolsets expose 35 tools");
            const mapped = new Set();
            for (const tool of tools.TOOLS) {
                assert.match(tool.name, /^[a-z]+(_[a-z]+)*$/, `${tool.name} must be snake_case`);
                assert.ok(tools.TOOLSETS.includes(tool.toolset), `${tool.name} has an unknown toolset`);
                assert.strictEqual(typeof tool.resolveMethod, "function", `${tool.name} must declare resolveMethod`);
                for (const method of tool.methods) {
                    assert.ok(routes.includes(method), `${tool.name} maps to missing route ${method}`);
                    mapped.add(method);
                }
                assert.ok(tool.kind === "flash" || typeof tool.request === "function", `${tool.name} has no request`);
            }
            assert.strictEqual(new Set(tools.TOOLS.map((tool) => tool.name)).size, tools.TOOLS.length);
            for (const method of routes)
                assert.ok(
                    mapped.has(method) || tools.EXCLUDED_METHODS.includes(method),
                    `route ${method} is neither mapped to an MCP tool nor explicitly excluded`
                );
            for (const method of tools.EXCLUDED_METHODS)
                assert.ok(routes.includes(method), `stale exclusion ${method}`);

            const listed = tools.TOOLS.map((tool) => ({
                name: tool.name,
                title: tool.title,
                description: tool.description,
                inputSchema: tool.inputSchema,
                annotations: tools.annotations(tool)
            }));
            const defaultListed = listed.filter(
                (entry) => tools.TOOLS.find((tool) => tool.name === entry.name).toolset !== "cubemx"
            );
            const defaultBytes = Buffer.byteLength(JSON.stringify({ tools: defaultListed }), "utf8");
            assert.ok(defaultBytes <= 24 * 1024, `default tools/list (${defaultBytes} bytes) exceeds 24 KiB gate`);
            const totalBytes = Buffer.byteLength(JSON.stringify({ tools: listed }), "utf8");
            assert.ok(totalBytes <= 28 * 1024, `all tools/list payload (${totalBytes} bytes) exceeds 28 KiB gate`);
            for (const entry of listed) {
                const schemaBytes = Buffer.byteLength(JSON.stringify(entry.inputSchema), "utf8");
                assert.ok(schemaBytes <= 2560, `${entry.name} schema (${schemaBytes} bytes) exceeds 2.5 KiB gate`);
            }
            const configBytes = Buffer.byteLength(
                JSON.stringify(listed.find((entry) => entry.name === "workspace_config").inputSchema),
                "utf8"
            );
            assert.ok(configBytes < 1536, `workspace_config schema (${configBytes} bytes) must stay compact`);
            assert.ok(Buffer.byteLength(INSTRUCTIONS, "utf8") <= 1536, "server instructions stay within 1.5 KiB");
            // Native domain-paged tools must not also advertise conflicting resultCursor paging.
            for (const name of ["variables_list", "peripherals_list", "svd_list", "debug_inspect"]) {
                const props = tools.TOOLS.find((tool) => tool.name === name).inputSchema.properties;
                assert.strictEqual(props.resultCursor, undefined, `${name} uses native paging, not resultCursor`);
            }
        }
    );

    await scenario("Derive read-only and destructive annotations from the shared method sets", () => {
        for (const method of [...READ_ONLY_METHODS, ...OBSERVATION_METHODS])
            assert.ok(routes.includes(method), `method set lists unknown route ${method}`);
        for (const tool of tools.TOOLS) {
            const hints = tools.annotations(tool);
            assert.strictEqual(hints.openWorldHint, tool.name === "svd_download");
            if (
                !tool.mutates &&
                !tool.destructive &&
                !tool.confirm &&
                tool.methods.every((method) => READ_ONLY_METHODS.has(method))
            )
                assert.strictEqual(hints.readOnlyHint, true, `${tool.name} only uses retry-safe methods`);
            if (hints.readOnlyHint)
                assert.ok(
                    tool.methods.every((method) => OBSERVATION_METHODS.has(method)),
                    `${tool.name} mutates`
                );
            if (tool.confirm || tool.destructive || tool.mutates)
                assert.strictEqual(hints.readOnlyHint, false, `${tool.name} cannot be read-only`);
        }
        const byName = Object.fromEntries(tools.TOOLS.map((tool) => [tool.name, tools.annotations(tool)]));
        assert.strictEqual(byName.workspace_list.readOnlyHint, true);
        assert.strictEqual(byName.workspace_status.readOnlyHint, true);
        assert.strictEqual(byName.workspace_config.readOnlyHint, false);
        assert.strictEqual(byName.workspace_sync.readOnlyHint, false);
        assert.strictEqual(byName.workspace_sync.destructiveHint, false);
        assert.strictEqual(byName.chip_read.readOnlyHint, true);
        assert.strictEqual(byName.chip_read.idempotentHint, false, "hardware reads are not retry-safe");
        for (const name of [
            "flash_program",
            "variables_write",
            "peripherals_write",
            "rtt_write",
            "cubemx_generate",
            "debug_control",
            "target_control",
            "chart_history_clear"
        ])
            assert.strictEqual(byName[name].destructiveHint, true, `${name} must be destructive`);
        assert.strictEqual(byName.flash_verify.destructiveHint, false);
    });

    await scenario("Reject unknown and malformed arguments before reaching the Bridge", () => {
        for (const tool of tools.TOOLS) {
            assert.strictEqual(tool.inputSchema.type, "object");
            assert.strictEqual(tool.inputSchema.additionalProperties, false, `${tool.name} must reject extra fields`);
            const check = validator.getValidator(tool.inputSchema);
            assert.strictEqual(check({ unexpected: true }).valid, false, `${tool.name} accepted an extra field`);
        }
        const tool = (name) => tools.TOOLS.find((entry) => entry.name === name);
        const schema = (name) => validator.getValidator(tool(name).inputSchema);

        // workspace_status & workspace_config
        assert.strictEqual(schema("workspace_status")({}).valid, true);
        assert.strictEqual(schema("workspace_status")({ sections: ["overview", "config", "permissions"] }).valid, true);
        assert.strictEqual(schema("workspace_status")({ sections: ["invalid"] }).valid, false);
        assert.strictEqual(schema("workspace_status")({ sections: ["overview", "overview"] }).valid, false);
        assert.deepStrictEqual(tool("workspace_status").request({}), {
            method: "workspace.status",
            params: { sections: ["overview"] }
        });
        assert.strictEqual(tool("workspace_status").request({ sections: ["discover"] }).timeoutMs, 60000);

        assert.strictEqual(
            schema("workspace_config")({
                elf: "build/app.elf",
                mcu: "target/stm32f4x.cfg",
                svdHash: "a".repeat(64),
                memorySource: "build/app.map",
                probeSerial: "0001A",
                debugSession: { sessionId: "s1" },
                resetPermissions: ["flash", "variables"],
                settings: { openocdPath: "/tmp/openocd" }
            }).valid,
            true
        );
        assert.strictEqual(schema("workspace_config")({ svdHash: "../bad.svd" }).valid, false);
        assert.strictEqual(schema("workspace_config")({ resetPermissions: ["unknown"] }).valid, false);
        assert.throws(() => tool("workspace_config").request({}), { code: "INVALID_PARAMS" });

        // probe_list & probe_select
        assert.strictEqual(schema("probe_list")({ scanTargets: true, deviceId: "USB-ID" }).valid, true);
        assert.strictEqual(schema("probe_list")({ scanTargets: true, deviceId: "" }).valid, false);
        assert.strictEqual(
            tool("probe_list").request({ scanTargets: true, deviceId: "USB-ID" }).method,
            "probe.scan.targets"
        );
        assert.strictEqual(tool("probe_list").request({}).method, "probe.list");

        assert.strictEqual(schema("probe_select")({ deviceId: "" }).valid, false);
        assert.strictEqual(schema("probe_select")({ deviceId: String.raw`USB\A` }).valid, true);
        assert.strictEqual(schema("probe_select")({ rebindTarget: true }).valid, true);
        assert.throws(() => tool("probe_select").request({}), { code: "PROBE_SELECTION_INVALID" });
        assert.deepStrictEqual(tool("probe_select").request({ deviceId: String.raw`USB\A`, rebindTarget: true }), {
            method: "probe.select",
            params: { deviceId: String.raw`USB\A`, rebindTarget: true }
        });

        // flash_plan / flash_program / flash_verify
        const plan = tool("flash_plan");
        assert.strictEqual(schema("flash_plan")({ profile: "app-2", scope: "all" }).valid, true);
        for (const invalid of [{ profile: "../escape" }, { scope: "erase" }, { file: "app.bin" }])
            assert.strictEqual(schema("flash_plan")(invalid).valid, false);
        assert.strictEqual(tools.annotations(plan).readOnlyHint, true);
        assert.strictEqual(plan.resolveMethod({ profile: "app" }), "deployment.plan");
        assert.strictEqual(plan.resolveMethod({}), "flash.plan");

        assert.strictEqual(schema("flash_program")({ transport: "usb" }).valid, false);
        assert.strictEqual(schema("flash_program")({ probeSerial: "0001A" }).valid, true);
        assert.strictEqual(schema("flash_verify")({ remember: true }).valid, false, "verification never remembers");

        // variables_list / variables_read
        assert.deepStrictEqual(tool("variables_list").request({ symbol: "g_motor", start: 0, count: 20 }), {
            method: "variables.describe",
            params: { name: "g_motor", start: 0, count: 20 }
        });
        assert.deepStrictEqual(tool("variables_list").request({ query: "motor", userOnly: true }), {
            method: "variables.list",
            params: { query: "motor", userOnly: true }
        });
        assert.strictEqual(schema("variables_read")({ variables: [] }).valid, false);
        assert.strictEqual(schema("variables_read")({ variables: ["tick", { name: "kp", type: "f32" }] }).valid, true);
        assert.deepStrictEqual(tool("variables_read").request({ variables: ["tick", { name: "kp", type: "f32" }] }), {
            method: "variables.read",
            params: { variables: [{ name: "tick" }, { name: "kp", type: "f32" }] }
        });
        const sampled = tool("variables_read").request({ variables: ["x"], count: 3, intervalMs: 1000 });
        assert.strictEqual(sampled.method, "variables.sample");
        assert.strictEqual(sampled.timeoutMs, 33000);

        // debug_control / debug_inspect
        assert.strictEqual(schema("debug_control")({ action: "erase" }).valid, false);
        assert.deepStrictEqual(tool("debug_control").request({ action: "start" }), {
            method: "debug.start",
            params: {}
        });
        assert.deepStrictEqual(tool("debug_control").request({ action: "attach" }), {
            method: "debug.start",
            params: { attach: true }
        });
        assert.deepStrictEqual(tool("debug_control").request({ action: "pause", threadId: 1 }), {
            method: "debug.control",
            params: { action: "pause", threadId: 1 }
        });
        assert.strictEqual(schema("debug_inspect")({ action: "variables", reference: "h", count: 101 }).valid, false);
        assert.strictEqual(schema("debug_inspect")({ action: "variables", reference: 3 }).valid, false);
        assert.strictEqual(schema("debug_inspect")({ action: "scopes", frame: 0 }).valid, false);
        assert.strictEqual(schema("debug_inspect")({ action: "scopes", frame: crypto.randomUUID() }).valid, true);
        assert.strictEqual(schema("debug_inspect")({ action: "variables", reference: "" }).valid, false);
        assert.deepStrictEqual(tool("debug_inspect").request({ action: "breakpoints" }), {
            method: "debug.breakpoints.list",
            params: {}
        });
        assert.deepStrictEqual(tool("debug_inspect").request({ frames: 5 }), {
            method: "debug.snapshot",
            params: { frames: 5 }
        });
    });

    await scenario("Expose RTT bounded wait, control actions, and strict schemas", () => {
        const tool = (name) => tools.TOOLS.find((item) => item.name === name);
        for (const name of ["rtt_read", "rtt_control", "rtt_write"]) assert.strictEqual(tool(name).toolset, "core");
        assert.strictEqual(tools.annotations(tool("rtt_read")).readOnlyHint, true);
        assert.ok(!tool("rtt_read").hardware);
        assert.strictEqual(tool("rtt_control").hardware, true);
        assert.strictEqual(tools.annotations(tool("rtt_control")).readOnlyHint, false);

        assert.strictEqual(tool("rtt_read").request({ encoding: "base64", maxBytes: 65536 }).params.maxBytes, 28672);
        const params = {
            channel: 3,
            generation: 7,
            cursor: 12,
            maxBytes: 64,
            encoding: "base64",
            waitMs: 2500,
            minBytes: 8
        };
        const req = tool("rtt_read").request(params);
        assert.deepStrictEqual(req.params, params);
        assert.strictEqual(req.timeoutMs, 20000);
        assert.strictEqual(tool("rtt_read").cancellable({ waitMs: 100 }), true);
        assert.strictEqual(tool("rtt_read").cancellable({}), false);

        const read = validator.getValidator(tool("rtt_read").inputSchema);
        assert.strictEqual(read(params).valid, true);
        assert.strictEqual(read({}).valid, true);
        assert.strictEqual(read({ channel: 0, from: "latest", waitMs: 200 }).valid, true);
        assert.strictEqual(read({ channel: 0, from: "start" }).valid, true);
        for (const invalid of [
            { channel: 256 },
            { cursor: -1 },
            { generation: 0.5 },
            { from: "middle" },
            { maxBytes: 65537 },
            { waitMs: 10001 },
            { waitMs: -1 },
            { minBytes: 0 },
            { encoding: "hex" },
            { data: "input" }
        ])
            assert.strictEqual(read(invalid).valid, false);

        const control = validator.getValidator(tool("rtt_control").inputSchema);
        assert.deepStrictEqual(tool("rtt_control").request({ action: "start" }), { method: "rtt.start", params: {} });
        assert.deepStrictEqual(tool("rtt_control").request({ action: "stop" }), { method: "rtt.stop", params: {} });
        assert.deepStrictEqual(
            tool("rtt_control").request({ action: "configure", channels: [0, 2], timestamps: true }),
            {
                method: "rtt.configure",
                params: { channels: [0, 2], timestamps: true }
            }
        );
        assert.deepStrictEqual(
            tool("rtt_control").request({ action: "record_start", outputDirectory: "logs/run-1", raw: true }),
            { method: "rtt.record", params: { action: "start", outputDirectory: "logs/run-1", raw: true } }
        );
        assert.deepStrictEqual(tool("rtt_control").request({ action: "record_stop" }), {
            method: "rtt.record",
            params: { action: "stop" }
        });
        for (const invalid of [{}, { action: "write" }, { action: "configure", channels: [0, 0] }])
            assert.strictEqual(control(invalid).valid, false);
        assert.throws(() => tool("rtt_control").request({ action: "start", raw: true }), { code: "INVALID_PARAMS" });
        assert.throws(() => tool("rtt_control").request({ action: "configure" }), { code: "INVALID_PARAMS" });
        assert.throws(() => tool("rtt_control").request({ action: "configure", channels: [0], raw: true }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("rtt_control").request({ action: "record_start" }), { code: "INVALID_PARAMS" });
        assert.throws(
            () => tool("rtt_control").request({ action: "record_start", outputDirectory: "logs", channels: [0] }),
            { code: "INVALID_PARAMS" }
        );
        assert.throws(() => tool("rtt_control").request({ action: "record_stop", raw: true }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("rtt_control").request({ action: "record_stop", channels: [0] }), {
            code: "INVALID_PARAMS"
        });
        assert.strictEqual(tool("rtt_control").resolveMethod({ action: "start" }), "rtt.start");
        assert.strictEqual(tool("rtt_control").resolveMethod({ action: "record_start" }), "rtt.record");
        assert.match(tool("rtt_read").description, /generation and nextCursor/);
        assert.ok(INSTRUCTIONS.includes("workspace_status"));
    });

    await scenario("Expose sampling, chart, watch, and SVD tools with bounded arguments", () => {
        const tool = (name) => tools.TOOLS.find((item) => item.name === name);
        const check = (name, params) => validator.getValidator(tool(name).inputSchema)(params).valid;

        for (const intervalMs of [0.01, 0.05, 0.1, 5, 10000]) {
            const args = { action: "start", intervalMs };
            assert.ok(check("sampling_control", args), String(intervalMs));
            assert.deepStrictEqual(tool("sampling_control").request(args), {
                method: "sampling.start",
                params: { intervalMs }
            });
        }
        assert.strictEqual(check("sampling_control", { action: "start", intervalMs: 0.009 }), false);
        assert.deepStrictEqual(tool("sampling_control").request({ action: "stop", intervalMs: 50 }), {
            method: "sampling.stop",
            params: {}
        });
        assert.deepStrictEqual(
            tool("sampling_control").request({
                action: "configure",
                frequencyHz: 37.3,
                clock: { adaptive: false, speedKhz: 5000 }
            }),
            {
                method: "sampling.configure",
                params: { frequencyHz: 37.3, clock: { adaptive: false, speedKhz: 5000 } }
            }
        );
        assert.throws(() => tool("sampling_control").request({ action: "configure" }), { code: "INVALID_PARAMS" });
        assert.throws(() => tool("sampling_control").request({ action: "start", frequencyHz: 20 }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("sampling_control").request({ action: "start", unlimited: true }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(
            () => tool("sampling_control").request({ action: "configure", frequencyHz: 20, intervalMs: 50 }),
            { code: "INVALID_PARAMS" }
        );
        // workspace_sync validates booleans and requires at least one enabled sync action.
        assert.strictEqual(check("workspace_sync", {}), true);
        assert.strictEqual(check("workspace_sync", { saveDocuments: true, refreshElf: false }), true);
        assert.deepStrictEqual(tool("workspace_sync").request({}), {
            method: "workspace.sync",
            params: { saveDocuments: false, refreshElf: true },
            timeoutMs: 60000
        });
        assert.throws(() => tool("workspace_sync").request({ saveDocuments: false, refreshElf: false }), {
            code: "INVALID_PARAMS"
        });
        const hash = "a".repeat(64);
        assert.strictEqual(
            check("cubemx_query", {
                operations: [{ command: "peripherals list" }],
                candidateHash: hash,
                filter: "channel|prescaler"
            }),
            true
        );
        assert.strictEqual(
            check("cubemx_query", { operations: [{ command: "peripherals list" }], candidateHash: "bad" }),
            false
        );
        assert.strictEqual(check("cubemx_query", { operations: [{ command: "peripherals list" }], filter: "" }), false);
        assert.deepStrictEqual(
            tool("cubemx_query").request({
                operations: [{ command: "peripherals list" }],
                candidateHash: hash,
                filter: "channel|prescaler"
            }).params,
            {
                operations: [{ command: "peripherals list" }],
                candidateHash: hash,
                filter: "channel|prescaler",
                full: false
            }
        );

        assert.deepStrictEqual(
            tool("watch_update").request({ action: "add", variables: ["counter"], destination: "chart", panelId: 2 }),
            {
                method: "watch.add",
                params: { variables: ["counter"], types: {}, destination: "chart", panelId: 2 }
            }
        );
        assert.deepStrictEqual(tool("watch_update").request({ action: "remove", variables: ["x"] }), {
            method: "watch.remove",
            params: { variables: ["x"], destination: "sidebar" }
        });
        assert.strictEqual(tools.annotations(tool("watch_update")).readOnlyHint, false);

        assert.strictEqual(
            tool("chart_history_query").request({ mode: "summary", variables: ["x"] }).params.summaryOnly,
            true
        );
        const names = Array.from({ length: 9 }, (_, i) => "s" + i);
        for (const mode of ["raw", "summary", "fft"])
            assert.equal(check("chart_history_query", { mode, variables: names, from: 1, to: 2 }), mode !== "fft");
        const fft = tool("chart_history_query").request({ mode: "fft", variables: ["x"], lastSeconds: 2, to: 10000 });
        assert.strictEqual(fft.method, "chart.fft");
        assert.strictEqual(fft.params.to - fft.params.from, 2000);
        assert.strictEqual(check("chart_history_clear", { panelId: 2 }), true);
        assert.strictEqual(check("chart_history_clear", {}), false);
        assert.strictEqual(check("chart_history_clear", { background: true }), true);
        assert.strictEqual(check("chart_history_clear", { background: true, panelId: 2 }), false);

        assert.strictEqual(check("svd_list", { count: 10, start: 0 }), true);
        assert.strictEqual(check("svd_list", { count: 101 }), false);
        assert.strictEqual(check("svd_download", {}), true);
        assert.strictEqual(check("svd_download", { url: "https://example.invalid" }), false);
        assert.strictEqual(tools.annotations(tool("svd_download")).openWorldHint, true);
        assert.strictEqual(tool("svd_download").request({}).timeoutMs, 300000);
    });

    await scenario("Route CubeMX inspect, query, prepare, generate, and operation", () => {
        const tool = (name) => tools.TOOLS.find((item) => item.name === name);
        const schema = (name) => validator.getValidator(tool(name).inputSchema);

        assert.deepStrictEqual(tool("cubemx_inspect").request({ mode: "commands" }), {
            method: "cubemx.inspect",
            params: { mode: "commands" }
        });
        assert.deepStrictEqual(tool("cubemx_inspect").request({ mode: "quick_check" }), {
            method: "cubemx.inspect",
            params: { mode: "quick_check" }
        });
        assert.deepStrictEqual(tool("cubemx_inspect").request({ mode: "status", operationId: "op-1", summary: true }), {
            method: "cubemx.status",
            params: { operationId: "op-1", summary: true }
        });

        const operations = [{ command: "peripherals enable", args: { peripheral: "USART1", override: true } }];
        assert.deepStrictEqual(tool("cubemx_query").request({ operations }), {
            method: "cubemx.query",
            params: { operations, full: false },
            timeoutMs: 360000
        });
        assert.ok(READ_ONLY_METHODS.has("cubemx.query"));
        assert.strictEqual(schema("cubemx_query")({ operations }).valid, true);
        for (const args of [
            {},
            { operations: [] },
            { operations: [{ args: {} }] },
            { operations: [{ command: "x", extra: 1 }] }
        ])
            assert.strictEqual(schema("cubemx_query")(args).valid, false, JSON.stringify(args));

        const prepare = tool("cubemx_prepare").request({ operations }, {});
        assert.deepStrictEqual(prepare, {
            method: "cubemx.prepare",
            params: { summary: true, full: false, operations },
            timeoutMs: 360000
        });
        const candidateHash = "a".repeat(64);
        assert.strictEqual(schema("cubemx_prepare")({ candidateHash, operations }).valid, true);
        assert.strictEqual(schema("cubemx_prepare")({ candidateHash: "bad", operations }).valid, false);
        assert.deepStrictEqual(tool("cubemx_prepare").request({ candidateHash, operations }, {}), {
            method: "cubemx.prepare",
            params: { summary: true, full: false, candidateHash, operations },
            timeoutMs: 360000
        });
        const inlinePrepare = tool("cubemx_prepare").request(
            { changes: { "PA5.Signal": "GPIO_Output" }, deletions: ["PB0.Locked"] },
            {}
        );
        assert.deepStrictEqual(inlinePrepare.params.changes, { "PA5.Signal": "GPIO_Output" });
        assert.deepStrictEqual(inlinePrepare.params.deletions, ["PB0.Locked"]);

        const prepared = tool("cubemx_prepare").result({
            generator: "cubemx2",
            ioc: "/ws/c593.ioc2",
            candidateHash,
            confirmationId: "secret",
            question: "Allow?"
        });
        assertFields(prepared, { confirmationId: undefined, candidateHash });
        assert.ok(prepared.nextStep.includes("cubemx_generate"));
        assert.ok(prepared.nextStep.includes(candidateHash));

        const gen = tool("cubemx_generate");
        assert.strictEqual(gen.confirm, true);
        assert.strictEqual(schema("cubemx_generate")({ candidateHash, wait: false }).valid, true);
        assert.strictEqual(schema("cubemx_generate")({ candidateHash: "ABC" }).valid, false);
        assert.strictEqual(gen.request({ wait: true }).method, "cubemx.execute");
        assert.strictEqual(gen.request({ wait: false }).method, "cubemx.start");
        assert.ok(gen.request({}).params.requestId, "generation calls carry an idempotency key");
        assert.deepStrictEqual(gen.plan({ candidateHash, requestId: "r" }).params, {
            summary: true,
            full: false,
            candidateHash
        });

        assert.deepStrictEqual(tool("cubemx_operation").request({ action: "deep_check" }), {
            method: "cubemx.check",
            params: { mode: "deep" }
        });
        assert.deepStrictEqual(tool("cubemx_operation").request({ action: "deep_check", wait: true }), {
            method: "cubemx.check",
            params: { mode: "deep", wait: true },
            timeoutMs: 360000
        });
        assert.strictEqual(tool("cubemx_operation").cancellable({ action: "deep_check", wait: true }), true);
        assert.strictEqual(tool("cubemx_operation").cancellable({ action: "deep_check" }), false);
        assert.throws(() => tool("cubemx_operation").request({ action: "deep_check", operationId: "op-1" }), {
            code: "INVALID_PARAMS"
        });
        assert.deepStrictEqual(tool("cubemx_operation").request({ action: "cancel", operationId: "op-1" }), {
            method: "cubemx.cancel",
            params: { operationId: "op-1" }
        });
        assert.throws(() => tool("cubemx_operation").request({ action: "cancel" }), { code: "INVALID_PARAMS" });
    });

    await scenario("Translate target, memory, peripheral, and sampling duration boundaries", () => {
        const tool = (name) => tools.TOOLS.find((item) => item.name === name);
        const valid = (name, args) => validator.getValidator(tool(name).inputSchema)(args).valid;
        assert.deepStrictEqual(tool("chip_read").request({ fields: ["pc"] }).params, { sections: [], fields: ["pc"] });
        assert.deepStrictEqual(tool("chip_read").request({}).params, { sections: ["identity"], fields: [] });
        assert.deepStrictEqual(tool("target_control").request({ action: "reset" }), {
            method: "target.control",
            params: { action: "reset" }
        });
        assert.ok(!valid("target_control", { action: "erase" }));
        assert.ok(valid("memory_read", { address: "0x20000000", length: 4096 }));
        assert.ok(valid("memory_read", { address: 536870912 }));
        assert.ok(!valid("memory_read", { address: "0x20000000", length: 4097 }));
        assert.ok(valid("debug_evaluate", { expression: "sensor.x" }));
        assert.ok(!valid("debug_evaluate", { expression: "" }));
        assert.deepStrictEqual(
            tool("peripherals_write").request({ writes: [{ target: "GPIOA.ODR", value: 1 }] }).params,
            { writes: [{ target: "GPIOA.ODR", value: "1" }] }
        );
        assert.strictEqual(
            tool("variables_read").request({ variables: ["x"], count: 1000, intervalMs: 1500 }).timeoutMs,
            1530000
        );
        assert.throws(
            () => tool("variables_read").request({ variables: ["x"], count: 1000, intervalMs: 1501 }),
            (error) =>
                error.code === "SAMPLE_DURATION_TOO_LONG" &&
                error.retryable === false &&
                error.details.maxDurationMs === 1500000 &&
                String(error.hint || "").includes("chart_export_csv")
        );
    });

    await scenario("Write chart CSV into the workspace and keep only small exports inline", () => {
        const csvTool = tools.TOOLS.find((item) => item.name === "chart_export_csv");
        const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mcp-csv-")));
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mcp-csv-outside-")));
        try {
            const context = { workspace };
            const csvRange = csvTool.request({ lastSeconds: 10, to: "2026-01-01T00:00:10Z" }).params;
            assert.strictEqual(csvRange.to - csvRange.from, 10000);
            assert.throws(() => csvTool.request({ from: "yesterday" }), { code: "INVALID_CSV_RANGE" });
            assert.throws(() => csvTool.request({ from: 1, lastSeconds: 1 }), { code: "INVALID_CSV_RANGE" });

            const metadata = { panelId: 1, names: ["x"], rowCount: 2, historyTruncated: false };
            const small = { ...metadata, csv: "time,x\n1,2\n" };
            assert.deepStrictEqual(csvTool.result(small, {}, context), small, "a small export stays inline");

            const original = path.join(workspace, "keep.txt");
            fs.writeFileSync(original, "original");
            for (const outputPath of ["keep.txt", "keep.txt ", ".csv"]) {
                assert.throws(() => csvTool.request({ outputPath }, context), { code: "EXPORT_PATH_INVALID" });
                assert.throws(() => csvTool.result(small, { outputPath }, context), { code: "EXPORT_PATH_INVALID" });
            }
            assert.equal(fs.readFileSync(original, "utf8"), "original");
            const written = csvTool.result(small, { outputPath: "exports/run.csv" }, context);
            const output = path.join(workspace, "exports", "run.csv");
            assert.deepStrictEqual(written, { ...metadata, output, bytes: 11 });
            assert.strictEqual(fs.readFileSync(output, "utf8"), small.csv);

            assert.ok(csvTool.result({ csv: "温度".repeat(10000) }).csvOmitted);
            const large = { ...metadata, csv: "x\n".repeat(20000) };
            const omitted = csvTool.result(large, {}, context);
            assert.strictEqual(omitted.csv, undefined, "a large export never goes inline");
            assertFields(omitted, { csvOmitted: true, bytes: 40000 });
            assert.ok(omitted.nextStep.includes("outputPath"));

            const params = { to: 0, lastSeconds: 1 };
            assert.ok(csvTool.request({ ...params, outputPath: "run.csv" }, context).params);
            for (const outputPath of [path.join(outside, "run.csv"), "../run.csv", "."])
                throwsCode(() => csvTool.request({ ...params, outputPath }, context), "PATH_OUTSIDE_WORKSPACE");
            let linked = false;
            try {
                fs.symlinkSync(outside, path.join(workspace, "link"), "junction");
                linked = true;
            } catch {
                // Symlinks may be unavailable to unprivileged users; the relative-path cases above still run.
            }
            if (linked)
                throwsCode(
                    () => csvTool.request({ ...params, outputPath: "link/run.csv" }, context),
                    "PATH_OUTSIDE_WORKSPACE"
                );
            assert.deepStrictEqual(fs.readdirSync(outside), [], "nothing is written outside the workspace");
        } finally {
            fs.rmSync(workspace, { recursive: true, force: true });
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });

    await scenario("Bound MCP peripheral discovery and keep detailed reads opt-in", () => {
        const tool = (name) => tools.TOOLS.find((entry) => entry.name === name);
        assert.deepEqual(tool("peripherals_list").request({}).params, { start: 0, includeFields: false });
        assert.deepEqual(tool("peripherals_list").request({ start: 4, includeFields: true }).params, {
            start: 4,
            includeFields: true
        });
        assert.equal(tool("peripherals_read").request({ targets: ["TIM2.CR1"] }).params.includeFields, false);
        assert.equal(tool("peripherals_read").request({ targets: ["TIM2.CR1.CEN"] }).params.includeFields, true);
        assert.equal(tool("cubemx_inspect").request({ mode: "keys" }).params.full, false);
        assert.equal(tool("cubemx_inspect").request({ mode: "status" }).params.summary, true);
        assert.equal(tool("cubemx_inspect").request({ mode: "status", summary: false }).params.summary, false);
        const reply = results.failure(new Error("failed"));
        const visible = JSON.parse(reply.content[0].text);
        assert.deepEqual(visible, reply.structuredContent);
        assert.equal(visible.nextActions, undefined);
        assert.equal(visible.error.suggestedActions, undefined);
        assert.equal(visible.error.likelyCause, undefined);
    });

    await scenario("Shorten oversized text into valid JSON while preserving control keys", () => {
        assert.strictEqual(results.text({ a: [1, 2] }), '{"a":[1,2]}');
        const samples = Array.from({ length: 5000 }, (_, index) => ({ t: index, values: { x: index * 1.5 } }));
        const longCursor = "cursor-" + "c".repeat(300);
        const value = {
            ok: false,
            tool: "chart_history_query",
            action: "chart.history.query",
            stage: "query",
            status: "partial",
            nextCursor: longCursor,
            failedIndices: [1, 3, 5],
            error: { code: "PARTIAL_FAILURE", retryable: true, message: "some failed", hint: "Retry with cursor." },
            count: 5000,
            samples,
            log: "y".repeat(100000)
        };
        const full = results.success(value);
        assert.strictEqual(full.structuredContent, value, "structuredContent keeps the full result");
        const text = full.content[0].text;
        assert.ok(text.length <= results.MAX_TEXT, `${text.length}`);
        const parsed = JSON.parse(text);
        assert.match(parsed.textTruncated, /Shortened from \d+ characters/);
        assert.strictEqual(parsed.ok, false);
        assert.strictEqual(parsed.tool, "chart_history_query");
        assert.strictEqual(parsed.action, "chart.history.query");
        assert.strictEqual(parsed.stage, "query");
        assert.strictEqual(parsed.status, "partial");
        assert.strictEqual(parsed.nextCursor, longCursor, "nextCursor must not be truncated");
        assert.deepStrictEqual(parsed.failedIndices, [1, 3, 5], "failedIndices must not be truncated");
        assert.strictEqual(parsed.error.code, "PARTIAL_FAILURE");
        assert.strictEqual(parsed.error.retryable, true);
        assert.strictEqual(parsed.error.hint, "Retry with cursor.");
        assert.strictEqual(parsed.count, 5000);
        assert.deepStrictEqual(parsed.samples[0], samples[0]);
        assert.match(parsed.samples.at(-1), /^… \d+ more items$/);
        assert.match(parsed.log, /more characters\]$/);
    });

    await scenario("Format probe-rs, custom YAML and custom backend connections in confirmation summaries", () => {
        const confirm = require("../src/mcp/confirm");
        const probeRsText = confirm.summary({
            question: "Approve write?",
            plan: {
                connection: {
                    kind: "probe-rs",
                    target: "STM32F407VGTx",
                    probe: "0483:3748:066EFF00",
                    transport: "swd",
                    speedKhz: 4000,
                    targetDescription: "targets/custom.yaml"
                },
                native: {
                    algorithm: "stm32f4",
                    speedKhz: 8000,
                    targetDescription: "targets/custom.yaml"
                }
            }
        });
        assert.ok(
            probeRsText.includes(
                "Connection: probe-rs STM32F407VGTx via 0483:3748:066EFF00 swd 4000 kHz target YAML targets/custom.yaml"
            )
        );
        assert.ok(probeRsText.includes("Native Flash: stm32f4, 8000 kHz, target YAML targets/custom.yaml"));
        const customText = confirm.summary({
            question: "Approve custom write?",
            plan: {
                connection: {
                    backendId: "wireless-dap",
                    target: "stm32h7x",
                    endpoint: "tcp:192.168.1.9:3240",
                    probeSerial: "ABC123"
                }
            }
        });
        assert.ok(customText.includes("Connection: wireless-dap stm32h7x via tcp:192.168.1.9:3240 serial ABC123"));
    });

    await scenario("Reject incompatible multi-action params, bad candidatePath, and clamp rtt_read minBytes", () => {
        const tool = (name) => tools.TOOLS.find((entry) => entry.name === name);
        assert.throws(() => tool("debug_inspect").request({ action: "stack", frames: 5 }), { code: "INVALID_PARAMS" });
        assert.throws(() => tool("debug_inspect").request({ action: "breakpoints", threadId: 1 }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("probe_list").request({ scanTargets: true, family: "stlink" }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("probe_list").request({ deviceId: "USB-1" }), { code: "INVALID_PARAMS" });
        assert.throws(() => tool("variables_list").request({ symbol: "g_x", query: "g" }), { code: "INVALID_PARAMS" });
        assert.throws(() => tool("variables_read").request({ variables: ["g_x"], intervalMs: 50 }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("cubemx_inspect").request({ mode: "keys", summary: false }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("cubemx_inspect").request({ mode: "status", prefix: "PA" }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("workspace_config").request({ settings: {} }), { code: "INVALID_PARAMS" });
        assert.throws(() => tool("chip_read").request({ sections: [] }), { code: "INVALID_PARAMS" });
        assert.throws(
            () => tool("chart_history_query").request({ mode: "fft", variables: ["x"], lastSeconds: 5, maxPoints: 10 }),
            { code: "INVALID_PARAMS" }
        );
        assert.throws(() => tool("rtt_read").request({ channels: [{ channel: 0 }], generation: 1 }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => tool("rtt_read").request({ maxBytes: 100, minBytes: 200 }), { code: "INVALID_PARAMS" });
        const clamped = tool("rtt_read").request({ maxBytes: 10000, minBytes: 8000 });
        assert.strictEqual(clamped.params.maxBytes, 6400);
        assert.strictEqual(clamped.params.minBytes, 6400);

        const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mcp-cand-")));
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mcp-cand-out-")));
        try {
            const outsideFile = path.join(outside, "evil.ioc");
            fs.writeFileSync(outsideFile, "Mcu.Name=STM32\n");
            throwsCode(
                () => tool("cubemx_generate").request({ candidatePath: "missing.ioc" }, { workspace: ws }),
                "FILE_NOT_FOUND"
            );
            throwsCode(
                () => tool("cubemx_generate").request({ candidatePath: outsideFile }, { workspace: ws }),
                "PATH_OUTSIDE_WORKSPACE"
            );
        } finally {
            fs.rmSync(ws, { recursive: true, force: true });
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });

    console.log("MCP tool catalog tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
