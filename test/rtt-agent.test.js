"use strict";

const assert = require("assert");
const { assertColumn, assertFields, rejectsCode, throwsCode } = require("./helpers/assertions");
const crypto = require("crypto");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { RttInputAuthorization } = require("../src/rttInputAuthorization");
const { createAgentRoutes } = require("../src/services/agentRoutes");
const { RttController } = require("../src/services/rttController");
const { RttTerminalService } = require("../src/services/rttTerminalService");
const { RttBuffer } = require("../src/rttBuffer");
const { TOOLS } = require("../src/mcp/tools");
const client = require("../src/agent/client");

function fixture() {
    const controller = new RttController({});
    const notices = [];
    const posts = [];
    const terminals = new RttTerminalService({
        vscode: {},
        controller: () => controller,
        onNotice: (notice) => notices.push(notice),
        post: (message) => posts.push(message)
    });
    controller.onStatus = (status) => terminals.onStatus(status);
    const host = { _rtt: controller, _rttTerminals: terminals };
    return { controller, terminals, notices, posts, routes: createAgentRoutes(host) };
}

// A running two-channel attachment with a recording terminal, a real authorization and in-memory workspace state.
function writeFixture() {
    const values = new Map([
        ["mcu.elfPath", "C:/fw/app.elf"],
        ["mcu.debugger", "interface/stlink.cfg"],
        ["mcu.mcuCore", "target/stm32h7x.cfg"]
    ]);
    const storage = {
        get: (key) => values.get(key),
        update: async (key, value) => (value === undefined ? values.delete(key) : values.set(key, value))
    };
    const writes = [];
    const raw = [];
    const host = {
        state: "running",
        generation: 1,
        elfSha256: "abc",
        fullAccess: false,
        _context: { workspaceState: storage },
        readElfSymbols: () => ({ elf: { sha256: host.elfSha256 } }),
        _rtt: {
            status: () => ({
                state: host.state,
                block: { address: 0x20000000 },
                channels: {
                    up: [{ index: 0 }, { index: 1 }],
                    down: [
                        { index: 0, size: 64 },
                        { index: 1, size: 64 }
                    ]
                },
                buffers: [
                    { channel: 0, generation: host.generation },
                    { channel: 1, generation: host.generation }
                ]
            })
        },
        _rttTerminals: {
            configuredLineEnding: () => "\n",
            writeAgentInput(channel, bytes, { echo }) {
                raw.push(bytes);
                writes.push({ channel, data: bytes.toString("utf8"), echo });
                return { bytes: bytes.length, maxBytes: 63 };
            }
        }
    };
    host._rttInputAuthorization = new RttInputAuthorization(storage, { fullAccess: () => host.fullAccess });
    return { host, storage, writes, raw, routes: createAgentRoutes(host) };
}

(async () => {
    await scenario("Status works before RTT starts and omits local servers and private error fields", async () => {
        const { controller, routes } = fixture();
        const rttStatus = async () => (await routes["workspace.status"]({ sections: ["rtt"] })).rtt;
        assert.deepStrictEqual(await rttStatus(), {
            state: "stopped",
            source: null,
            reason: null,
            yieldedFor: null,
            retry: null,
            block: null,
            channels: null,
            firmwareChannels: [],
            missingChannels: [],
            buffers: [],
            configuredPollingIntervalMs: null,
            pollingIntervalMs: null,
            targetDroppedBytes: null,
            targetTelemetry: { available: false, reason: "RTT_NOT_RUNNING", sampledAt: null, channels: [] },
            recovery: null,
            selectedChannels: [0],
            timestamps: false,
            recording: {
                enabled: false,
                raw: false,
                maxBytesPerFile: 8 * 1024 * 1024,
                outputDirectory: null,
                files: [],
                failedChannels: []
            }
        });
        assert.strictEqual("error" in (await rttStatus()), false);
        controller._servers = [{ channel: 0, port: 12345 }];
        controller.error = Object.assign(new Error("failure"), { code: "RTT_START_TIMEOUT", details: { port: 12345 } });
        const status = await rttStatus();
        assert.deepStrictEqual(status.error, { code: "RTT_START_TIMEOUT", message: "failure" });
        assert.strictEqual("servers" in status, false);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(status)), status);
    });

    await scenario(
        "Agent status keeps uncertain and partial mode outcomes while filtering private details",
        async () => {
            const { controller, routes } = fixture();
            controller.error = Object.assign(new Error("mode could not be verified"), {
                code: "RTT_READBACK_MISMATCH",
                details: {
                    resultUnknown: true,
                    writeAcknowledged: true,
                    attempted: 0x20000030,
                    expectedFlags: 2,
                    actualFlags: 1,
                    completedChannels: [0, 2, -1, "3", 256],
                    completed: [{ index: 0, flags: 2, mode: "block", port: 12345, private: true }, null],
                    port: 12345,
                    socket: { secret: true },
                    commandCount: 10
                }
            });
            assert.deepStrictEqual((await routes["workspace.status"]({ sections: ["rtt"] })).rtt.error, {
                code: "RTT_READBACK_MISMATCH",
                message: "mode could not be verified",
                details: {
                    resultUnknown: true,
                    writeAcknowledged: true,
                    attempted: 0x20000030,
                    expectedFlags: 2,
                    actualFlags: 1,
                    completedChannels: [0, 2],
                    completed: [{ index: 0, flags: 2, mode: "block" }]
                }
            });
        }
    );

    await scenario("a GBK channel reads as text without cutting a character across reads", () => {
        const { controller, routes } = fixture();
        const buffer = new RttBuffer({ generation: 1 });
        buffer.append(Buffer.of(0xce, 0xc2, 0xb6));
        controller.state = "running";
        controller.channels = { up: [{ index: 0, encoding: "gbk" }], down: [] };
        controller._buffers.set(0, buffer);
        const first = routes["rtt.read"]({ generation: 1, cursor: 0 });
        assertFields(first, { text: "温", textEncoding: "gbk", nextCursor: 2 });
        buffer.append(Buffer.of(0xc8));
        const second = routes["rtt.read"]({ generation: 1, cursor: first.nextCursor });
        assertFields(second, { text: "度", nextCursor: 4 });
    });

    await scenario("All RTT routes reject non-objects and unknown keys before accessing the host", async () => {
        const routes = createAgentRoutes({});
        for (const method of ["read", "start", "stop"]) {
            for (const params of [null, [], 1, "x", false, { unknown: true }, { write: "command" }]) {
                await rejectsCode(async () => routes[`rtt.${method}`](params), "INVALID_PARAMS");
            }
        }
        for (const [key, values] of Object.entries({
            channel: [-1, 256, 0.5, "0", null],
            generation: [-1, Number.MAX_SAFE_INTEGER + 1, NaN, "1"],
            cursor: [-1, Infinity, 0.5, "1"],
            maxBytes: [0, 65537, 0.5, "1"],
            encoding: [null, "UTF8", "hex", 1]
        })) {
            for (const value of values) throwsCode(() => routes["rtt.read"]({ [key]: value }), "INVALID_PARAMS");
        }
        for (const method of ["start", "stop"])
            await rejectsCode(async () => routes[`rtt.${method}`]({ channel: 0 }), "INVALID_PARAMS");
    });

    await scenario("Reads propagate controller errors and use documented defaults without hardware", () => {
        const { controller, routes } = fixture();
        throwsCode(() => routes["rtt.read"](), "RTT_NOT_RUNNING");
        controller.state = "running";
        throwsCode(() => routes["rtt.read"](), "RTT_UNKNOWN_CHANNEL");
        const buffer = new RttBuffer();
        buffer.append("a".repeat(17000));
        controller._buffers.set(0, buffer);
        const read = routes["rtt.read"]();
        assert.strictEqual(read.channel, 0);
        assert.strictEqual(read.text.length, 16384);
        const batch = routes["rtt.read"]({
            channels: [{ channel: 0, generation: read.generation, cursor: 5 }, { channel: 1 }]
        });
        assert.strictEqual(batch.channels[0].nextCursor, 4405);
        assert.strictEqual(batch.channels[1].error.code, "RTT_UNKNOWN_CHANNEL");
        assert.throws(() => routes["rtt.read"]({ channels: [{ channel: 0 }], cursor: 0 }), { code: "INVALID_PARAMS" });
        assertFields(read, { nextCursor: 16384, more: true });
        assert.strictEqual("data" in read, false);
        assert.strictEqual("dataBase64" in read, false);
    });

    await scenario("UTF-8 holds incomplete tails at both the byte limit and the current buffer end", () => {
        for (const char of ["é", "温", "😀"]) {
            for (let length = 1; length < Buffer.byteLength(char); length++) {
                const { controller, routes } = fixture();
                const buffer = new RttBuffer({ generation: 7 });
                controller.state = "running";
                controller._buffers.set(0, buffer);
                const bytes = Buffer.from(char);
                buffer.append(Buffer.concat([Buffer.from("a"), bytes.subarray(0, length)]));
                const first = routes["rtt.read"]();
                assertFields(first, { text: "a", nextCursor: 1 });
                assert.strictEqual(first.more, false, "a held tail needs more bytes, so looping on more cannot help");
                const tail = routes["rtt.read"]({ generation: 7, cursor: 1 });
                assert.strictEqual(tail.text, "");
                assert.strictEqual(tail.nextCursor, tail.cursor);
                buffer.append(bytes.subarray(length));
                const limited = routes["rtt.read"]({ generation: 7, cursor: 1, maxBytes: length });
                assert.strictEqual(limited.text, char, "a limit below one character still makes progress");
                assert.strictEqual(limited.nextCursor, 1 + bytes.length);
                const complete = routes["rtt.read"]({ generation: 7, cursor: 1 });
                assertFields(complete, { text: char, more: false });
                assert.strictEqual(complete.nextCursor, 1 + bytes.length);
                assert.strictEqual(routes["rtt.read"]({ generation: 7, cursor: complete.nextCursor }).text, "");
            }
        }
    });

    await scenario("Base64 preserves exact bytes even across a UTF-8 boundary", () => {
        const { controller, routes } = fixture();
        const buffer = new RttBuffer({ generation: 2 });
        const bytes = Buffer.concat([Buffer.from("a温"), Buffer.from([0xff, 0, 0xf0])]);
        buffer.append(bytes);
        controller.state = "running";
        controller._buffers.set(255, buffer);
        const first = routes["rtt.read"]({ channel: 255, maxBytes: 2, encoding: "base64" });
        assert.deepStrictEqual(Buffer.from(first.dataBase64, "base64"), bytes.subarray(0, 2));
        assertFields(first, { nextCursor: 2, more: true });
        assert.strictEqual("text" in first, false);
        const rest = routes["rtt.read"]({ channel: 255, generation: 2, cursor: 2, encoding: "base64" });
        assert.deepStrictEqual(Buffer.from(rest.dataBase64, "base64"), bytes.subarray(2));
        assert.strictEqual(rest.nextCursor, bytes.length);
    });

    await scenario("Stale cursors reset and evictions report dropped bytes", () => {
        const { controller, routes } = fixture();
        const buffer = new RttBuffer({ generation: 3, maxBytes: 4 });
        buffer.append("abcdef");
        controller.state = "running";
        controller._buffers.set(0, buffer);
        const stale = routes["rtt.read"]({ generation: 2, cursor: 1 });
        assertFields(stale, { reset: true, cursor: 2, text: "cdef" });
        assert.strictEqual(routes["rtt.read"]({ generation: 3, cursor: 999 }).reset, true);
        const dropped = routes["rtt.read"]({ generation: 3, cursor: 0 });
        assertFields(dropped, { reset: false, droppedBytes: 2 });
    });

    await scenario(
        "Agent start rethrows original failures while sidebar start still returns false with a notice",
        async () => {
            const { controller, routes, terminals, notices } = fixture();
            const failure = Object.assign(new Error("probe preparation failed"), { code: "CONFIG_INCOMPLETE" });
            controller.start = async () => {
                throw failure;
            };
            await assert.rejects(routes["rtt.start"](), (error) => error === failure);
            assert.strictEqual(notices.length, 1);
            assert.strictEqual(await terminals.startCommand(), false);
            assert.strictEqual(notices.length, 2);
            assert.strictEqual(notices[1].titleKey, "notice.rttStartFailed");
            controller.start = async () => {
                controller.state = "starting";
                controller._retry = { attempts: 1, delayMs: 200, reason: "initializing" };
                return controller.status();
            };
            const started = await routes["rtt.start"]({});
            assert.strictEqual(started.state, "starting");
            assert.strictEqual(terminals.state, "starting");
            assert.strictEqual(started.retry.attempts, 1);
            assert.strictEqual("servers" in started, false);
            assert.strictEqual((await terminals.startCommand()).state, "starting");
        }
    );

    await scenario("Stop uses the terminal flow and is idempotent even before a start", async () => {
        const { routes, terminals } = fixture();
        let stops = 0;
        const stop = terminals.stopCommand.bind(terminals);
        terminals.stopCommand = async () => {
            stops++;
            await stop();
        };
        const first = await routes["rtt.stop"]();
        assert.strictEqual(first.state, "stopped");
        assert.deepStrictEqual(await routes["rtt.stop"]({}), first);
        assert.strictEqual(stops, 2);
    });

    await scenario("RTT input is exposed through one confirmed Bridge route and MCP tool", () => {
        const routes = Object.keys(createAgentRoutes({})).filter((method) => method.startsWith("rtt."));
        assert.deepStrictEqual(routes, [
            "rtt.configure",
            "rtt.record",
            "rtt.read",
            "rtt.start",
            "rtt.stop",
            "rtt.write"
        ]);
        assertColumn(
            TOOLS.filter((tool) => tool.name.startsWith("rtt_")),
            "name",
            ["rtt_read", "rtt_control", "rtt_write"]
        );
        const tool = TOOLS.find((entry) => entry.name === "rtt_write");
        assertFields(tool, { confirm: true, destructive: true });
        assert.deepStrictEqual(tool.request({ text: "help", confirmationId: "x", remember: true }), {
            method: "rtt.write",
            params: { text: "help" }
        });
        for (const set of [client.READ_ONLY_METHODS, client.OBSERVATION_METHODS, client.DRIVER_SETUP_METHODS])
            assert.strictEqual(set.has("rtt.write"), false, "RTT input is state-changing and never retried");
        assert.strictEqual(client.OBSERVATION_METHODS.has("rtt.read"), true);
        assert.strictEqual(client.DRIVER_SETUP_METHODS.has("rtt.start"), true);
        assert.strictEqual(client.DRIVER_SETUP_METHODS.has("rtt.read"), false);
        for (const method of ["rtt.start", "rtt.stop"]) {
            const diagnostic = client.diagnosticForError(
                Object.assign(new Error("timeout"), {
                    code: "BRIDGE_TIMEOUT",
                    details: { method, resultUnknown: true }
                }),
                { operation: method }
            );
            assert.ok(diagnostic.error.hint.includes("workspace.status"));
        }
    });
    await scenario("RTT input asks for a plan-bound confirmation and writes only the approved bytes", async () => {
        const { host, routes, writes, storage } = writeFixture();
        const plan = await routes["rtt.write"]({ text: "reset now" });
        assert.strictEqual(plan.confirmationRequired, true);
        assert.deepStrictEqual(plan.choices, ["once", "workspace", "deny"]);
        assert.deepStrictEqual(plan.rttInput, {
            channel: 0,
            downChannel: 0,
            bytes: 10,
            sha256: crypto.createHash("sha256").update("reset now\n").digest("hex"),
            text: "reset now",
            lineEnding: "\n"
        });
        assert.deepStrictEqual(plan.elf, { path: "C:/fw/app.elf", sha256: "abc" });
        assert.deepStrictEqual(writes, [], "the plan writes nothing");
        // The ID is bound to the bytes: other text or another ending is refused.
        for (const changed of [{ text: "reset" }, { text: "reset now", lineEnding: "crlf" }])
            await rejectsCode(
                routes["rtt.write"]({ ...changed, confirmationId: plan.confirmationId }),
                "RTT_INPUT_CONFIRMATION_INVALID"
            );
        const again = await routes["rtt.write"]({ text: "reset now" });
        const done = await routes["rtt.write"]({ text: "reset now", confirmationId: again.confirmationId });
        assert.strictEqual(done.written, true);
        assert.strictEqual(done.authorization.mode, "once");
        assert.deepStrictEqual(writes, [{ channel: 0, data: "reset now\n", echo: "reset now" }]);
        await rejectsCode(
            routes["rtt.write"]({ text: "reset now", confirmationId: again.confirmationId }),
            "RTT_INPUT_CONFIRMATION_INVALID"
        );
        // A reattachment between plan and confirmation invalidates the ID.
        const stale = await routes["rtt.write"]({ text: "x", lineEnding: "none" });
        host.generation = 9;
        await rejectsCode(
            routes["rtt.write"]({ text: "x", lineEnding: "none", confirmationId: stale.confirmationId }),
            "RTT_INPUT_CONFIRMATION_INVALID"
        );
        assert.strictEqual(storage.get("agent.rttInputTrusted"), undefined, "once never remembers");
    });

    await scenario("native RTT approvals cannot move between selected USB probes", async () => {
        const { host, routes, writes } = writeFixture();
        let probe = "c251:f001:LU_2022_8888";
        host._rtt.nativeInputIdentity = () => ({
            backend: "probe-rs",
            probe,
            target: "STM32H750VB",
            elfPath: "C:/fw/app.elf",
            elfSha256: "abc"
        });
        const params = { channel: 0, text: "status" };
        const plan = await routes["rtt.write"](params);
        assert.equal(plan.probe, probe);
        probe = "c251:f001:another";
        await rejectsCode(
            routes["rtt.write"]({ ...params, confirmationId: plan.confirmationId }),
            "RTT_INPUT_CONFIRMATION_INVALID"
        );
        assert.deepEqual(writes, []);
    });

    await scenario("A remembered RTT input grant covers one channel of one firmware build", async () => {
        const { host, routes, writes } = writeFixture();
        await rejectsCode(routes["rtt.write"]({ text: "a", remember: true }), "RTT_INPUT_CONFIRMATION_INVALID");
        const plan = await routes["rtt.write"]({ text: "a" });
        const done = await routes["rtt.write"]({ text: "a", confirmationId: plan.confirmationId, remember: true });
        assertFields(done.authorization, { mode: "workspace", trusted: true });
        const direct = await routes["rtt.write"]({ text: "b" });
        assert.strictEqual(direct.written, true);
        assert.strictEqual(direct.authorization.mode, "workspace");
        assert.strictEqual(writes.length, 2);
        assert.strictEqual((await routes["rtt.write"]({ channel: 1, text: "b" })).confirmationRequired, true);
        host.elfSha256 = "rebuilt";
        assert.strictEqual((await routes["rtt.write"]({ text: "b" })).confirmationRequired, true);
        host.elfSha256 = "abc";
        const summary = (await routes["workspace.status"]({ sections: ["permissions"] })).permissions.rtt;
        assertColumn(summary.grants, "channel", [0]);
        await routes["workspace.config"]({ resetPermissions: ["rtt"] });
        assert.strictEqual((await routes["rtt.write"]({ text: "b" })).confirmationRequired, true);
        // Without a known ELF digest only a one-time approval is offered.
        host.elfSha256 = "";
        const anonymous = await routes["rtt.write"]({ text: "b" });
        assert.deepStrictEqual(anonymous.choices, ["once", "deny"]);
        await rejectsCode(
            routes["rtt.write"]({ text: "b", confirmationId: anonymous.confirmationId, remember: true }),
            "RTT_INPUT_CONFIRMATION_INVALID"
        );
    });

    await scenario(
        "RTT input isolates backends and serials and blocks 24h trust and fullAccess on anonymous endpoints",
        async () => {
            const { host, routes, writes } = writeFixture();
            let activeIdentity = {
                backend: "xrdap",
                probe: "cmsis-dap.cfg",
                endpoint: "COM7",
                target: "target/stm32h7x.cfg",
                anonymous: true
            };
            host._rtt.inputConnectionIdentity = () => activeIdentity;
            host.fullAccess = true;
            for (const idcode of ["00000000", "0", 0, "invalid"]) {
                activeIdentity.targetIdentity = { cpuid: "410FC241", idcode };
                assert.equal((await routes["rtt.write"]({ text: "help" })).confirmationRequired, true);
            }
            delete activeIdentity.targetIdentity;
            // Anonymous serial endpoints cannot bypass confirmation via fullAccess or remember 24h trust.
            const anonPlan = await routes["rtt.write"]({ text: "help" });
            assert.strictEqual(anonPlan.confirmationRequired, true);
            assert.deepStrictEqual(anonPlan.choices, ["once", "deny"]);
            assert.strictEqual(writes.length, 0);
            await rejectsCode(
                routes["rtt.write"]({ text: "help", confirmationId: anonPlan.confirmationId, remember: true }),
                "RTT_INPUT_CONFIRMATION_INVALID"
            );
            const anonRetry = await routes["rtt.write"]({ text: "help" });
            // Changing endpoint invalidates the pending one-time confirmation.
            activeIdentity = { ...activeIdentity, endpoint: "COM8" };
            await rejectsCode(
                routes["rtt.write"]({ text: "help", confirmationId: anonRetry.confirmationId }),
                "RTT_INPUT_CONFIRMATION_INVALID"
            );
            const anonConfirm = await routes["rtt.write"]({ text: "help" });
            const anonDone = await routes["rtt.write"]({ text: "help", confirmationId: anonConfirm.confirmationId });
            assert.strictEqual(anonDone.authorization.mode, "once");
            assert.strictEqual(writes.length, 1);

            // Non-anonymous XR-DAP USB serial binds 24h trust to backend + serial; switching serial/backend invalidates it.
            host.fullAccess = false;
            activeIdentity = {
                backend: "xrdap",
                probe: "cmsis-dap.cfg",
                probeSerial: "XR-1",
                target: "target/stm32h7x.cfg",
                anonymous: false
            };
            const usbPlan = await routes["rtt.write"]({ text: "status" });
            assert.deepStrictEqual(usbPlan.choices, ["once", "workspace", "deny"]);
            await routes["rtt.write"]({ text: "status", confirmationId: usbPlan.confirmationId, remember: true });
            assert.strictEqual((await routes["rtt.write"]({ text: "next" })).authorization.mode, "workspace");
            activeIdentity = { ...activeIdentity, probeSerial: "XR-2" };
            assert.strictEqual((await routes["rtt.write"]({ text: "next" })).confirmationRequired, true);
            activeIdentity = { ...activeIdentity, probeSerial: "XR-1", backend: "openocd" };
            assert.strictEqual((await routes["rtt.write"]({ text: "next" })).confirmationRequired, true);

            // Real RttController.inputConnectionIdentity marks anonymous XR-DAP serial & unverified custom backends anonymous.
            const { controller } = fixture();
            controller._hostSession = {
                options: {
                    backend: "xrdap",
                    probe: "cmsis-dap.cfg",
                    target: "target/stm32h7x.cfg",
                    selectionIdentity: { kind: "serial", endpoint: "COM7", anonymous: true }
                }
            };
            assert.deepStrictEqual(controller.inputConnectionIdentity(), {
                backend: "xrdap",
                probe: "cmsis-dap.cfg",
                endpoint: "COM7",
                target: "target/stm32h7x.cfg",
                anonymous: true
            });
            controller._hostSession = {
                options: {
                    backendId: "probe-rs",
                    native: {
                        elf: "C:/fw/app.elf",
                        elfSha256: "abc",
                        vendorId: 0x0483,
                        productId: 0x3748,
                        serial: "ST-9",
                        chip: "STM32H750VB",
                        protocol: "swd"
                    }
                }
            };
            assert.deepStrictEqual(controller.inputConnectionIdentity(), {
                backend: "probe-rs",
                elfPath: "C:/fw/app.elf",
                elfSha256: "abc",
                probe: "483:3748:ST-9",
                target: "STM32H750VB",
                transport: "swd",
                anonymous: false
            });
        }
    );

    await scenario("Full access writes RTT input directly; raw bytes are sent exactly and not echoed", async () => {
        const { host, routes, writes, raw } = writeFixture();
        host.fullAccess = true;
        const done = await routes["rtt.write"]({ dataBase64: Buffer.from([3, 0x1b, 0xff]).toString("base64") });
        assert.strictEqual(done.authorization.mode, "full");
        assert.strictEqual(writes[0].echo, undefined);
        assert.deepStrictEqual([...raw[0]], [3, 0x1b, 0xff]);
        // Control characters in text are echoed as escapes, never as live terminal sequences.
        await routes["rtt.write"]({ text: "a\x1b[2Jb\tc", lineEnding: "none" });
        assert.strictEqual(writes[1].echo, "a\\x1b[2Jb\tc");
    });

    await scenario("RTT input validates its parameters and the attachment before asking", async () => {
        const { host, routes, writes } = writeFixture();
        for (const params of [
            {},
            { text: "a", dataBase64: "AQ==" },
            { text: 1 },
            { text: "a", lineEnding: "LF" },
            { dataBase64: "AQ==", lineEnding: "lf" },
            { dataBase64: "not base64!" },
            { dataBase64: "" },
            { text: "", lineEnding: "none" },
            { text: "x".repeat(1024) },
            { channel: 256, text: "a" },
            { channel: "0", text: "a" },
            { text: "a", unknown: true }
        ])
            await rejectsCode(routes["rtt.write"](params), "INVALID_PARAMS", JSON.stringify(params));
        await rejectsCode(routes["rtt.write"]({ channel: 5, text: "a" }), "RTT_UNKNOWN_CHANNEL");
        host.state = "stopped";
        await rejectsCode(routes["rtt.write"]({ text: "a" }), "RTT_NOT_RUNNING");
        assert.deepStrictEqual(writes, []);
    });

    await scenario(
        "Agent rtt.read returns decoded UTF-8 lines for defmt channels while base64 preserves wire bytes",
        () => {
            const rawBuf = new RttBuffer({ generation: 4 });
            const decodedBuf = new RttBuffer({ generation: 4 });
            rawBuf.append(Buffer.from([0x05, 0x2a, 0x3b, 0x00]));
            decodedBuf.append(Buffer.from("0.005 [INFO] hello 42 (src/main.rs:10)\n", "utf8"));
            const host = {
                _rtt: {
                    channelFormat: (ch) => (ch === 0 ? "defmt" : "text"),
                    channelEncoding: () => "utf-8",
                    read: (ch, req) => {
                        assert.strictEqual(ch, 0);
                        return rawBuf.read(req);
                    },
                    readDecoded: (ch, req) => {
                        assert.strictEqual(ch, 0);
                        return decodedBuf.read(req);
                    }
                }
            };
            const routes = createAgentRoutes(host);
            const textReply = routes["rtt.read"]({ channel: 0, encoding: "utf8" });
            assert.strictEqual(textReply.format, "defmt");
            assertFields(textReply, { text: "0.005 [INFO] hello 42 (src/main.rs:10)\n", generation: 4 });
            const rawReply = routes["rtt.read"]({ channel: 0, encoding: "base64" });
            assert.strictEqual(rawReply.format, undefined);
            assert.deepStrictEqual(Buffer.from(rawReply.dataBase64, "base64"), Buffer.from([0x05, 0x2a, 0x3b, 0x00]));
        }
    );

    await scenario(
        "rtt_read waitMs/minBytes wakes on data, handles timeout/abort/stop cleanly, enforces waiter cap, and leaks zero listeners",
        async () => {
            const clock = new FakeClock();
            const controller = new RttController({}, { clock });
            controller.state = "running";
            controller.channels = { up: [{ index: 0, downChannel: 0 }], down: [{ index: 0, size: 64 }] };
            const buf = new RttBuffer({ generation: 7 });
            controller._buffers.set(0, buf);
            const host = { _rtt: controller };
            const routes = createAgentRoutes(host);

            // Immediate hit: buffer already has >= minBytes, returns synchronously without subscribing.
            buf.append(Buffer.from("ready\n", "utf8"));
            const immediate = routes["rtt.read"]({ channel: 0, waitMs: 2000, minBytes: 5 });
            assert.strictEqual(immediate.text, "ready\n");
            assert.strictEqual(controller._dataListeners.size, 0);
            assert.strictEqual(controller._statusListeners.size, 0);

            // Delayed wake: wait for >= 4 bytes from nextCursor; partial chunk (2 bytes) keeps waiting, second chunk wakes immediately.
            const cursor = immediate.nextCursor;
            const pending = routes["rtt.read"]({
                channel: 0,
                generation: 7,
                cursor,
                waitMs: 5000,
                minBytes: 4
            });
            assert.strictEqual(controller._dataListeners.size, 1);
            assert.strictEqual(controller._statusListeners.size, 1);
            buf.append(Buffer.from("OK", "utf8"));
            controller._notifyData(0);
            await Promise.resolve();
            assert.strictEqual(controller._dataListeners.size, 1, "still waiting until minBytes=4 is met");
            buf.append(Buffer.from("!\n", "utf8"));
            controller._notifyData(0);
            const woken = await pending;
            assert.strictEqual(woken.text, "OK!\n");
            assert.strictEqual(woken.nextCursor, cursor + 4);
            assert.strictEqual(controller._dataListeners.size, 0);
            assert.strictEqual(controller._statusListeners.size, 0);

            // Timeout: returns accumulated bytes (< minBytes) after waitMs via FakeClock without real sleep.
            const c2 = woken.nextCursor;
            const timed = routes["rtt.read"]({
                channel: 0,
                generation: 7,
                cursor: c2,
                waitMs: 1000,
                minBytes: 10
            });
            buf.append(Buffer.from("hi", "utf8"));
            controller._notifyData(0);
            await clock.advance(999);
            await Promise.resolve();
            assert.strictEqual(controller._dataListeners.size, 1);
            await clock.advance(1);
            const afterTimeout = await timed;
            assert.strictEqual(afterTimeout.text, "hi");
            assert.strictEqual(controller._dataListeners.size, 0);

            // Abort: context.onAbort wakes and unsubscribes immediately.
            let abortFn = null;
            const abortCtx = {
                aborted: false,
                onAbort: (fn) => {
                    abortFn = fn;
                    return () => {
                        abortFn = null;
                    };
                }
            };
            const abortedRead = routes["rtt.read"](
                { channel: 0, generation: 7, cursor: afterTimeout.nextCursor, waitMs: 5000, minBytes: 8 },
                abortCtx
            );
            assert.strictEqual(controller._dataListeners.size, 1);
            abortCtx.aborted = true;
            abortFn();
            const afterAbort = await abortedRead;
            assert.strictEqual(afterAbort.text, "");
            assert.strictEqual(controller._dataListeners.size, 0);

            const failedSubscription = {
                onAbort: () => {
                    throw new Error("subscription failed");
                }
            };
            await assert.rejects(
                routes["rtt.read"](
                    { channel: 0, generation: 7, cursor: afterAbort.nextCursor, waitMs: 500 },
                    failedSubscription
                ),
                /subscription failed/
            );
            assert.strictEqual(controller._dataListeners.size, 0);
            assert.strictEqual(controller._statusListeners.size, 0);

            // Concurrent waiter cap (max 8): 9th concurrent waiter rejects with RTT_WAIT_LIMIT_EXCEEDED.
            const waiters = [];
            for (let i = 0; i < 8; i++) {
                waiters.push(
                    routes["rtt.read"]({
                        channel: 0,
                        generation: 7,
                        cursor: afterAbort.nextCursor,
                        waitMs: 2000,
                        minBytes: 1
                    })
                );
            }
            await assert.rejects(
                routes["rtt.read"]({
                    channel: 0,
                    generation: 7,
                    cursor: afterAbort.nextCursor,
                    waitMs: 2000,
                    minBytes: 1
                }),
                { code: "RTT_WAIT_LIMIT_EXCEEDED" }
            );
            controller.channels.up.push({ index: 1 });
            controller._buffers.set(1, new RttBuffer({ generation: 7 }));
            waiters.push(routes["rtt.read"]({ channel: 1, generation: 7, cursor: 0, waitMs: 2000, minBytes: 1 }));
            // Each channel has its own quota. Stop wakes both channels.
            controller.state = "stopped";
            controller._postStatus();
            const stoppedResults = await Promise.all(waiters);
            assert.ok(stoppedResults.every((item) => item.stopped === true));
            assert.strictEqual(controller._dataListeners.size, 0);
            assert.strictEqual(controller._statusListeners.size, 0);
        }
    );

    await scenario("rtt_write returns generation, beforeCursor, and afterCursor for immediate read-back", async () => {
        const clock = new FakeClock();
        const controller = new RttController({}, { clock });
        controller.state = "running";
        controller.channels = { up: [{ index: 0, downChannel: 0 }], down: [{ index: 0, size: 64 }] };
        const buf = new RttBuffer({ generation: 11 });
        buf.append(Buffer.from("boot\n", "utf8"));
        controller._buffers.set(0, buf);
        const host = {
            _rtt: controller,
            _rttTerminals: {
                configuredLineEnding: () => "\n",
                writeAgentInput: async (_ch, bytes) => {
                    // Simulate firmware immediately echoing a response while write completes.
                    buf.append(Buffer.from("pong\n", "utf8"));
                    controller._notifyData(0);
                    return { bytes: bytes.length };
                }
            },
            _rttInputAuthorization: new RttInputAuthorization({ get: () => undefined, update: async () => {} })
        };
        const routes = createAgentRoutes(host);
        const plan = await routes["rtt.write"]({ text: "ping" });
        const written = await routes["rtt.write"]({ text: "ping", confirmationId: plan.confirmationId });
        assert.strictEqual(written.written, true);
        assert.strictEqual(written.generation, 11);
        assert.strictEqual(written.beforeCursor, 5);
        assert.strictEqual(written.afterCursor, 10);
        const reply = routes["rtt.read"]({
            channel: 0,
            generation: written.generation,
            cursor: written.beforeCursor,
            waitMs: 1000,
            minBytes: 4
        });
        assert.strictEqual(reply.text, "pong\n");
    });

    await scenario("rtt_read from='latest' jumps to tail immediately and waits only for new bytes", async () => {
        const clock = new FakeClock();
        const controller = new RttController({}, { clock });
        controller.state = "running";
        controller.channels = { up: [{ index: 0, downChannel: 0 }], down: [{ index: 0, size: 64 }] };
        const buf = new RttBuffer({ generation: 15 });
        buf.append(Buffer.from("old-telemetry-line-1\nold-telemetry-line-2\n", "utf8"));
        controller._buffers.set(0, buf);
        const routes = createAgentRoutes({ _rtt: controller });

        // Immediate jump to tail skips all buffered history in O(1).
        const jumped = routes["rtt.read"]({ channel: 0, from: "latest" });
        assert.strictEqual(jumped.generation, 15);
        assert.strictEqual(jumped.cursor, buf.end);
        assert.strictEqual(jumped.nextCursor, buf.end);
        assert.strictEqual(jumped.text, "");
        assert.strictEqual(jumped.more, false);

        // Waiting with from='latest' pins the tail once and returns only bytes arriving afterwards.
        const waiting = routes["rtt.read"]({ channel: 0, from: "latest", waitMs: 500, minBytes: 5 });
        buf.append(Buffer.from("OK,ack\n", "utf8"));
        controller._notifyData(0);
        const fresh = await waiting;
        assert.strictEqual(fresh.text, "OK,ack\n");
        assert.strictEqual(fresh.cursor, jumped.nextCursor);
        assert.strictEqual(fresh.nextCursor, buf.end);

        // Batch mode with from='latest' isolates unknown channels cleanly.
        const batch = routes["rtt.read"]({ channels: [{ channel: 0 }, { channel: 99 }], from: "latest" });
        assert.strictEqual(batch.channels[0].nextCursor, buf.end);
        assert.strictEqual(batch.channels[0].text, "");
        assert.strictEqual(batch.channels[1].error.code, "RTT_UNKNOWN_CHANNEL");

        // Combining from='latest' with explicit cursor or generation is rejected.
        assert.throws(() => routes["rtt.read"]({ channel: 0, from: "latest", cursor: 0 }), { code: "INVALID_PARAMS" });
        assert.throws(() => routes["rtt.read"]({ channel: 0, from: "latest", generation: 15 }), {
            code: "INVALID_PARAMS"
        });
        assert.throws(() => routes["rtt.read"]({ channel: 0, from: "middle" }), { code: "INVALID_PARAMS" });
    });

    await scenario(
        "rtt_read validates cursor/generation pairing, VT 0xFF boundary, non-UTF-8 tails, small maxBytes, fast-fail wait, and write pre-validation",
        async () => {
            const clock = new FakeClock();
            const controller = new RttController({}, { clock });
            controller.state = "running";
            controller.channels = {
                up: [
                    { index: 0, downChannel: 0, encoding: "utf-8" },
                    { index: 1, downChannel: 1, encoding: "gbk" }
                ],
                down: [{ index: 0, size: 16 }]
            };
            const buf0 = new RttBuffer({ generation: 21 });
            buf0.append(Buffer.from([0x61, 0xff])); // 'a' + SEGGER VT marker 0xFF
            controller._buffers.set(0, buf0);
            const buf1 = new RttBuffer({ generation: 21 });
            // Invalid byte 0xff followed by complete GBK char (0xd6, 0xd0 = '中') and split trailing lead byte 0xd6.
            buf1.append(Buffer.from([0xff, 0xd6, 0xd0, 0xd6]));
            controller._buffers.set(1, buf1);
            const routes = createAgentRoutes({ _rtt: controller });

            // Unpaired cursor / generation and from='start' + cursor are rejected.
            throwsCode(() => routes["rtt.read"]({ channel: 0, cursor: 0 }), "INVALID_PARAMS");
            throwsCode(() => routes["rtt.read"]({ channel: 0, generation: 21 }), "INVALID_PARAMS");
            throwsCode(() => routes["rtt.read"]({ channel: 0, from: "start", cursor: 0 }), "INVALID_PARAMS");
            throwsCode(() => routes["rtt.read"]({ channel: 0, from: "start", generation: 21 }), "INVALID_PARAMS");

            // 0xFF is NOT a UTF-8 lead byte so it must not be held back indefinitely.
            const vtRead = routes["rtt.read"]({ channel: 0, maxBytes: 16 });
            assert.strictEqual(vtRead.nextCursor, 2);

            // Non-UTF-8 encoding holds back trailing split multibyte byte even after an earlier invalid byte.
            const gbkRead = routes["rtt.read"]({ channel: 1, maxBytes: 16 });
            assert.strictEqual(gbkRead.nextCursor, 3, "trailing split GBK lead byte must be held for next read");
            assert.ok(gbkRead.text.includes("中"));

            // Small maxBytes (< 4) caps ASCII output strictly and reports more: true.
            buf0.append(Buffer.from("abcdef", "utf8"));
            const tiny = routes["rtt.read"]({ channel: 0, generation: 21, cursor: 2, maxBytes: 2 });
            assert.strictEqual(tiny.text, "ab");
            assert.strictEqual(tiny.more, true);
            assert.strictEqual(tiny.nextCursor, 4);

            // Batch wait fails fast (0 ms) when every requested channel already errored.
            const startNow = clock.now();
            const failedBatch = await routes["rtt.read"]({
                channels: [{ channel: 99 }],
                waitMs: 5000
            });
            assert.strictEqual(clock.now(), startNow, "all-error batch must not wait for waitMs");
            assert.strictEqual(failedBatch.channels[0].error.code, "RTT_UNKNOWN_CHANNEL");

            // rtt_write rejects malformed base64, missing down buffer, and oversize payload BEFORE issuing confirmationId.
            const wf = writeFixture();
            wf.host._rtt.status = () => ({
                state: "running",
                block: { address: 0x20000000 },
                channels: { up: [{ index: 0 }, { index: 1 }], down: [{ index: 0, size: 16 }] },
                buffers: []
            });
            await rejectsCode(wf.routes["rtt.write"]({ channel: 0, dataBase64: "abc" }), "INVALID_PARAMS");
            await rejectsCode(wf.routes["rtt.write"]({ channel: 1, text: "hi" }), "RTT_INPUT_UNAVAILABLE");
            await rejectsCode(
                wf.routes["rtt.write"]({ channel: 0, text: "0123456789abcdef" }), // 16 bytes + "\n" > 15 usable bytes
                "RTT_WRITE_TOO_LARGE"
            );
        }
    );

    console.log("RTT Agent tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
