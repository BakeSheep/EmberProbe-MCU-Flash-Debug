"use strict";
// Drift checks between the MCP tool catalog and Bridge routes, read-only annotation sources, schema strictness and
// tool categories.
const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { AjvJsonSchemaValidator } = require("@modelcontextprotocol/sdk/validation/ajv-provider.js");

const tools = require("../src/mcp/tools");
const results = require("../src/mcp/results");

const { READ_ONLY_METHODS } = require("../src/agent/client");

const validator = new AjvJsonSchemaValidator();

(async () => {
    await scenario("Reject unknown and malformed arguments before reaching the Bridge", () => {
        for (const tool of tools.TOOLS) {
            assert.strictEqual(tool.inputSchema.type, "object");
            assert.strictEqual(tool.inputSchema.additionalProperties, false, `${tool.name} must reject extra fields`);
            const check = validator.getValidator(tool.inputSchema);
            assert.strictEqual(check({ unexpected: true }).valid, false, `${tool.name} accepted an extra field`);
        }
        const schema = (name) => validator.getValidator(tools.TOOLS.find((tool) => tool.name === name).inputSchema);
        assert.strictEqual(schema("config_set")({ values: { openocdPath: "/tmp/x" } }).valid, true);
        assert.strictEqual(schema("config_set")({ values: { mcu: "target/stm32f4x.cfg" } }).valid, true);
        const { AGENT_FORBIDDEN_KEYS } = require("../src/workspaceSettings");
        const configSet = tools.TOOLS.find((tool) => tool.name === "config_set");
        const registered = Object.fromEntries(
            require("../package.json")
                .contributes.configuration.flatMap((group) =>
                    Object.entries(group.properties).map(([key, definition]) => [
                        key.slice("emberprobe.".length),
                        definition.default
                    ])
                )
                .filter(([key]) => !AGENT_FORBIDDEN_KEYS.has(key))
        );
        assert.strictEqual(schema("config_set")({ values: registered }).valid, true);
        assert.deepStrictEqual(
            Object.keys(configSet.inputSchema.properties.values.properties).sort(),
            [...Object.keys(registered), "elf", "debugger", "mcu", "svd", "iocPath"].sort()
        );
        for (const forbidden of AGENT_FORBIDDEN_KEYS) {
            assert.strictEqual(schema("config_set")({ values: { [forbidden]: "x" } }).valid, false);
        }
        assert.strictEqual(schema("config_set")({ values: { agentFullAccess: true } }).valid, false);
        assert.strictEqual(
            schema("config_set")({ values: { "rtt.channels": [{ index: 1, unknown: true }] } }).valid,
            false
        );
        for (const mode of ["auto", "enable", "disable"]) {
            const params = { values: { cmsisDapQuirk: mode } };
            assert.strictEqual(schema("config_set")(params).valid, true);
            assert.deepStrictEqual(configSet.request(params), { method: "config.set", params });
        }
        for (const mode of ["", "invalid", true])
            assert.strictEqual(schema("config_set")({ values: { cmsisDapQuirk: mode } }).valid, false);
        assert.strictEqual(schema("probe_select")({ deviceId: "" }).valid, false);
        assert.strictEqual(schema("probe_select")({ deviceId: String.raw`USB\A` }).valid, true);
        const selectProbe = tools.TOOLS.find((tool) => tool.name === "probe_select");
        assert.deepStrictEqual(selectProbe.request({ deviceId: String.raw`USB\A` }), {
            method: "probe.select",
            params: { deviceId: String.raw`USB\A` }
        });
        const preview = tools.TOOLS.find((tool) => tool.name === "deployment_plan");
        assert.strictEqual(schema("deployment_plan")({ profile: "app-2", scope: "all" }).valid, true);
        for (const invalid of [{ profile: "../escape" }, { scope: "erase" }, { file: "app.bin" }])
            assert.strictEqual(schema("deployment_plan")(invalid).valid, false);
        assert.strictEqual(tools.annotations(preview).readOnlyHint, true);
        assert.deepStrictEqual(preview.request({ profile: "app" }), {
            method: "deployment.plan",
            params: { profile: "app" }
        });
        assert.strictEqual(schema("flash_program")({ transport: "usb" }).valid, false);
        assert.strictEqual(schema("flash_program")({ probeSerial: "0001A" }).valid, true);
        assert.strictEqual(schema("flash_verify")({ remember: true }).valid, false, "verification never remembers");
        assert.strictEqual(schema("variables_read")({ variables: [] }).valid, false);
        assert.strictEqual(schema("variables_read")({ variables: ["tick", { name: "kp", type: "f32" }] }).valid, true);
        assert.strictEqual(schema("debug_control")({ action: "erase" }).valid, false);
        assert.strictEqual(schema("debug_start")({ attach: "yes" }).valid, false);
        assert.strictEqual(schema("debug_start")({ attach: true }).valid, true);
        const debugStart = tools.TOOLS.find((tool) => tool.name === "debug_start");
        assert.deepStrictEqual(debugStart.request({ attach: true }), {
            method: "debug.start",
            params: { attach: true }
        });
        assert.deepStrictEqual(debugStart.request({}), { method: "debug.start", params: {} });
        assert.strictEqual(schema("debug_inspect")({ action: "variables", reference: "h", count: 101 }).valid, false);
        // The Bridge issues string handles; DAP integers must be rejected before reaching it.
        assert.strictEqual(schema("debug_inspect")({ action: "variables", reference: 3 }).valid, false);
        assert.strictEqual(schema("debug_inspect")({ action: "scopes", frame: 0 }).valid, false);
        assert.strictEqual(schema("debug_inspect")({ action: "scopes", frame: crypto.randomUUID() }).valid, true);
        assert.strictEqual(schema("debug_inspect")({ action: "variables", reference: "" }).valid, false);
    });

    await scenario("Expose shared sampling, chart and RTT controls with bounded arguments", () => {
        const tool = (name) => tools.TOOLS.find((item) => item.name === name);
        const check = (name, params) => validator.getValidator(tool(name).inputSchema)(params).valid;
        const cases = [
            [
                "sampling_configure",
                "sampling.configure",
                { frequencyHz: 37.3, clock: { adaptive: false, speedKhz: 5000 } },
                [{}, { frequencyHz: 100000.1 }, { clock: { adaptive: false, speedKhz: 1234 } }]
            ],
            ["chart_history_status", "chart.history.status", { panelId: 2 }, [{ panelId: 0 }]],
            ["chart_history_clear", "chart.history.clear", { panelId: 2 }, [{}, { panelId: 0 }]],
            ["watch_list", "watch.list", { panelId: 2 }, [{ panelId: "2" }]],
            [
                "rtt_configure",
                "rtt.configure",
                { channels: [0, 2], timestamps: true },
                [{}, { channels: [0, 0] }, { channels: [256] }]
            ],
            [
                "rtt_record",
                "rtt.record",
                { action: "start", outputDirectory: "logs/run-1", raw: true },
                [{ action: "start" }, { action: "stop", raw: true }]
            ]
        ];
        for (const [name, method, params, rejected] of cases) {
            assert.ok(check(name, params), name);
            for (const input of rejected) assert.strictEqual(check(name, input), false, name);
            assert.deepStrictEqual(tool(name).request(params), { method, params });
        }
        for (const frequencyHz of [1000, 100000]) assert.ok(check("sampling_configure", { frequencyHz }));
        assert.strictEqual(tools.annotations(tool("chart_panels_list")).readOnlyHint, true);
        assert.strictEqual(tools.annotations(tool("chart_history_status")).readOnlyHint, true);
        assert.strictEqual(tools.annotations(tool("chart_history_clear")).destructiveHint, true);
        assert.strictEqual(tools.annotations(tool("rtt_record")).readOnlyHint, false);
        for (const [name, method] of [
            ["watch_add", "watch.add"],
            ["watch_remove", "watch.remove"]
        ]) {
            const request = tool(name).request({ variables: ["counter"], destination: "chart", panelId: 2 });
            assert.strictEqual(request.method, method);
            assert.strictEqual(request.params.panelId, 2);
        }
    });

    await scenario("Expose discovery, SVD management and the memory source through validated tools", () => {
        const cases = [
            ["project_discover", "project.discover", {}, { apply: true }],
            ["openocd_check", "openocd.check", {}, { executable: "another-command" }],
            ["probe_scan_targets", "probe.scan.targets", { deviceId: "USB-ID" }, { deviceId: "" }],
            ["svd_list", "svd.list", { count: 10, start: 0 }, { count: 101 }],
            ["svd_bind", "svd.bind", { hash: "" }, { hash: "../device.svd" }],
            ["svd_download", "svd.download", {}, { url: "https://example.invalid" }],
            ["memory_source_get", "memory.source.get", {}, { elf: "another.elf" }],
            ["memory_source_set", "memory.source.set", { file: "" }, { file: null }]
        ];
        for (const [name, method, valid, invalid] of cases) {
            const tool = tools.TOOLS.find((entry) => entry.name === name);
            const validate = validator.getValidator(tool.inputSchema);
            assert.strictEqual(validate(valid).valid, true, name);
            assert.strictEqual(validate(invalid).valid, false, name);
            assert.strictEqual(tool.request(valid).method, method);
        }
        const config = tools.TOOLS.find((entry) => entry.name === "config_get");
        const download = tools.TOOLS.find((entry) => entry.name === "svd_download");
        assert.strictEqual(tools.annotations(download).openWorldHint, true);
        assert.strictEqual(download.request({}).timeoutMs, 300000);
        assert.deepStrictEqual(config.request({ resolveOpenOcd: true }), {
            method: "config.get",
            params: { resolveOpenOcd: true }
        });
    });

    await scenario("Route CubeMX2 operations, queries and candidate hashes", () => {
        const tool = (name) => tools.TOOLS.find((item) => item.name === name);
        const operations = [{ command: "peripherals enable", args: { peripheral: "USART1", override: true } }];
        assert.deepStrictEqual(tool("cubemx_query").request({ operations }), {
            method: "cubemx.query",
            params: { operations },
            timeoutMs: 360000
        });
        assert.ok(READ_ONLY_METHODS.has("cubemx.query"));
        const schema = (name) => validator.getValidator(tool(name).inputSchema);
        assert.strictEqual(schema("cubemx_query")({ operations }).valid, true);
        for (const args of [
            {},
            { operations: [] },
            { operations: [{ args: {} }] },
            { operations: [{ command: "x", extra: 1 }] }
        ])
            assert.strictEqual(schema("cubemx_query")(args).valid, false, JSON.stringify(args));
        assert.strictEqual(
            schema("cubemx_query")({ operations: [{ command: "x", args: { a: { b: 1 } } }] }).valid,
            false
        );
        const prepare = tool("cubemx_prepare").request({ operations }, {});
        assert.deepStrictEqual(prepare, {
            method: "cubemx.prepare",
            params: { summary: true, full: false, operations },
            timeoutMs: 360000
        });
        assert.strictEqual(tool("cubemx_prepare").request({}, {}).timeoutMs, 30000);
        const candidateHash = "a".repeat(64);
        const prepared = tool("cubemx_prepare").result({
            generator: "cubemx2",
            ioc: "/ws/c593.ioc2",
            candidateHash,
            confirmationId: "secret",
            question: "Allow?"
        });
        assert.strictEqual(prepared.confirmationId, undefined);
        assert.strictEqual(prepared.candidateHash, candidateHash);
        assert.ok(prepared.nextStep.includes(candidateHash));
        for (const name of ["cubemx_start", "cubemx_execute"]) {
            assert.strictEqual(schema(name)({ candidateHash }).valid, true);
            assert.strictEqual(schema(name)({ candidateHash: "ABC" }).valid, false);
            const request = tool(name).request({ candidateHash, requestId: "r" });
            assert.deepStrictEqual(request.params, { candidateHash, requestId: "r" });
            assert.deepStrictEqual(tool(name).plan(request.params).params, {
                summary: true,
                full: false,
                candidateHash
            });
        }
    });

    await scenario("Refuse samples that outlast the client call budget", () => {
        const sample = tools.TOOLS.find((item) => item.name === "variables_sample");
        assert.strictEqual(sample.request({ variables: ["x"], count: 1000, intervalMs: 1500 }).timeoutMs, 1530000);
        assert.throws(
            () => sample.request({ variables: ["x"], count: 1000, intervalMs: 1501 }),
            (error) =>
                error.code === "SAMPLE_DURATION_TOO_LONG" &&
                error.retryable === false &&
                error.details.maxDurationMs === 1500000 &&
                error.suggestedActions.some((action) => action.includes("variables_export_csv"))
        );
    });

    await scenario("Write chart CSV into the workspace and keep only small exports inline", () => {
        const csvTool = tools.TOOLS.find((item) => item.name === "variables_export_csv");
        const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mcp-csv-")));
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mcp-csv-outside-")));
        try {
            const context = { workspace };
            const metadata = { panelId: 1, names: ["x"], rowCount: 2, historyTruncated: false };
            const small = { ...metadata, csv: "time,x\n1,2\n" };
            assert.deepStrictEqual(csvTool.result(small, {}, context), small, "a small export stays inline");

            const written = csvTool.result(small, { outputPath: "exports/run.csv" }, context);
            const output = path.join(workspace, "exports", "run.csv");
            assert.deepStrictEqual(written, { ...metadata, output, bytes: 11 });
            assert.strictEqual(fs.readFileSync(output, "utf8"), small.csv);

            const large = { ...metadata, csv: "x\n".repeat(20000) };
            const omitted = csvTool.result(large, {}, context);
            assert.strictEqual(omitted.csv, undefined, "a large export never goes inline");
            assert.strictEqual(omitted.csvOmitted, true);
            assert.strictEqual(omitted.bytes, 40000);
            assert.ok(omitted.nextStep.includes("outputPath"));

            const params = { to: 0, lastSeconds: 1 };
            assert.ok(csvTool.request({ ...params, outputPath: "run.csv" }, context).params);
            for (const outputPath of [path.join(outside, "run.csv"), "../run.csv", "."])
                assert.throws(() => csvTool.request({ ...params, outputPath }, context), {
                    code: "PATH_OUTSIDE_WORKSPACE"
                });
            let linked = false;
            try {
                fs.symlinkSync(outside, path.join(workspace, "link"), "junction");
                linked = true;
            } catch {
                // Symlinks may be unavailable to unprivileged users; the relative-path cases above still run.
            }
            if (linked)
                assert.throws(() => csvTool.request({ ...params, outputPath: "link/run.csv" }, context), {
                    code: "PATH_OUTSIDE_WORKSPACE"
                });
            assert.deepStrictEqual(fs.readdirSync(outside), [], "nothing is written outside the workspace");
        } finally {
            fs.rmSync(workspace, { recursive: true, force: true });
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });

    await scenario("Shorten oversized text into valid JSON and keep small results unchanged", () => {
        assert.strictEqual(results.text({ a: [1, 2] }), '{"a":[1,2]}');
        const samples = Array.from({ length: 5000 }, (_, index) => ({ t: index, values: { x: index * 1.5 } }));
        const value = { count: 5000, samples, log: "y".repeat(100000) };
        const full = results.success(value);
        assert.strictEqual(full.structuredContent, value, "structuredContent keeps the full result");
        const text = full.content[0].text;
        assert.ok(text.length <= results.MAX_TEXT, `${text.length}`);
        const parsed = JSON.parse(text);
        assert.match(parsed.textTruncated, /structuredContent holds the full result/);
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

    console.log("MCP tool catalog tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
