"use strict";
const assert = require("assert");
const { assertFields, rejectsCode, throwsCode } = require("./helpers/assertions");
const { scenario } = require("./helpers/scenario");
const { createAgentRoutes } = require("../src/services/agentRoutes");
const { AgentDebugInspection } = require("../src/services/agentDebugInspection");
const { DebugSessionBridge } = require("../src/services/debugSessionBridge");
const { RtosViewService } = require("../src/services/rtosViewService");
const { diagnosticForError } = require("../src/agent/client");

(async () => {
    for (const method of ["debug.inspect", "debug.status", "rtos.snapshot"]) {
        const diagnostic = diagnosticForError(
            Object.assign(new Error("timeout"), { code: "BRIDGE_TIMEOUT", details: { method } }),
            { operation: method }
        );
        assert.strictEqual(diagnostic.error.details.resultUnknown, false, `${method} is a read-only request`);
        assert.strictEqual(diagnostic.error.retryable, true);
    }
    const calls = [];
    let hook = null;
    let threadId = 7;
    const session = {
        id: "core-0",
        type: "emberprobe",
        async customRequest(command, params) {
            calls.push({ command, params });
            if (hook) await hook(command);
            switch (command) {
                case "threads":
                    return { body: { threads: [{ id: threadId, name: "Worker" }] } };
                case "stackTrace":
                    return { stackFrames: [{ id: 0, name: "app::Worker::run", line: 42 }], totalFrames: 1 };
                case "scopes":
                    return require("../src/debug/session").EmberDebugSession.prototype.handle.call(
                        {
                            reference: () => ({ file: "main.c" }),
                            handleFor: ({ scopeKind }) =>
                                ({ locals: 10, globals: 11, statics: 12, registers: 13 })[scopeKind]
                        },
                        command,
                        params
                    );
                case "variables":
                    return {
                        variables: [
                            { name: "samples", type: "std::vector<int>", value: "length 205", variablesReference: 20 },
                            { name: "ticks", type: "uint64_t", value: "18446744073709551615", variablesReference: 0 }
                        ]
                    };
                case "emberprobe.rtosSnapshot":
                    return {
                        kernel: { name: "FreeRTOS", supported: true },
                        tasks: [{ taskKey: "0x20000100", name: "Worker", priority: 3, stack: {} }],
                        partial: true,
                        diagnostics: ["stack bounds unavailable"]
                    };
                default:
                    throw new Error(`Unexpected DAP command ${command}`);
            }
        }
    };
    const bridge = new DebugSessionBridge({ trackSessions: false });
    bridge.sessions.set(session.id, session);
    bridge.paused = true;
    bridge.stopEpoch = 1;
    const inspection = new AgentDebugInspection(bridge);
    await scenario("Collect a stack and its locals with one thread lookup", async () => {
        const snapshot = await inspection.snapshot();
        assert.strictEqual(snapshot.locals[1].value, "18446744073709551615");
        assert.deepStrictEqual(
            calls.map((c) => c.command),
            ["threads", "stackTrace", "scopes", "variables"]
        );
        calls.length = 0;
    });
    const threads = await inspection.inspect({ action: "threads" });
    assert.strictEqual(threads.threads[0].id, 7);
    assert.strictEqual(threads.sessionId, session.id);
    const stack = await inspection.inspect({ action: "stack", threadId: 7, start: 2, count: 3 });
    const frame = stack.stackFrames[0].frame;
    assert.strictEqual(stack.stackFrames[0].id, undefined);
    assert.deepStrictEqual(calls.at(-1).params, { threadId: 7, startFrame: 2, levels: 3 });
    const scopes = await inspection.inspect({ action: "scopes", frame });
    assert.strictEqual(calls.at(-1).params.frameId, 0, "DAP frame zero is valid");
    const reference = scopes.scopes[0].reference;
    const variables = await inspection.inspect({
        action: "variables",
        reference,
        start: 100,
        count: 5,
        filter: "indexed"
    });
    assert.deepStrictEqual(calls.at(-1).params, { variablesReference: 10, start: 100, count: 5, filter: "indexed" });
    assertFields(variables.variables[1], { value: "18446744073709551615", reference: null });
    assert(variables.variables[0].reference);
    await inspection.inspect({ action: "variables", reference: variables.variables[0].reference });
    assert.strictEqual(calls.at(-1).params.variablesReference, 20);

    for (const params of [
        { action: "evaluate", expression: "reset()" },
        { action: "stack", threadId: 0 },
        { action: "stack", threadId: 7, count: 101 },
        { action: "variables", reference, start: -1 },
        { action: "variables", reference, filter: "all" }
    ])
        await rejectsCode(inspection.inspect(params), "DEBUG_INSPECTION_INVALID");
    // DAP integers are not handles: a numeric reference is malformed rather than expired.
    for (const params of [
        { action: "variables", reference: 10 },
        { action: "scopes", frame: 0 },
        { action: "scopes", frame: "" }
    ])
        await rejectsCode(inspection.inspect(params), "DEBUG_INSPECTION_INVALID");
    await rejectsCode(
        inspection.inspect({ action: "variables", reference: "unknown-handle" }),
        "DEBUG_INSPECTION_STALE"
    );
    await rejectsCode(inspection.inspect({ action: "scopes", frame: reference }), "DEBUG_INSPECTION_STALE");
    threadId = 8;
    await rejectsCode(inspection.inspect({ action: "stack", threadId: 7 }), "DEBUG_TASK_EXITED");
    threadId = 7;
    await scenario("An unmatched task address directs the caller to current DAP thread IDs", async () => {
        await assert.rejects(inspection.inspect({ action: "stack", threadId: 0x20000100 }), {
            code: "DEBUG_TASK_EXITED",
            message: /threadId.*debug_inspect.*threads/
        });
    });
    bridge.handleRequest(session, { type: "request", command: "writeMemory" });
    await rejectsCode(inspection.inspect({ action: "variables", reference }), "DEBUG_INSPECTION_STALE");
    bridge.handleMessage(session, { type: "event", event: "invalidated", body: { areas: ["variables"] } });
    assert.strictEqual(bridge.inspectionEpoch, 2);
    bridge.writing = true;
    await rejectsCode(inspection.inspect({ action: "threads" }), "DEBUG_CONTROL_BUSY");
    bridge.writing = false;
    bridge.transitionKind = "step";
    await rejectsCode(inspection.inspect({ action: "threads" }), "DEBUG_STATE_TRANSITION");
    bridge.transitionKind = "";
    hook = async () => {
        bridge.stopEpoch++;
    };
    await rejectsCode(inspection.inspect({ action: "threads" }), "DEBUG_INSPECTION_STALE");
    hook = async () => {
        throw Object.assign(new Error("GDB failure"), { code: "GDB_TEST_FAILURE" });
    };
    await rejectsCode(inspection.inspect({ action: "threads" }), "GDB_TEST_FAILURE");
    hook = null;
    bridge.paused = false;
    await rejectsCode(inspection.inspect({ action: "threads" }), "TARGET_NOT_PAUSED");
    bridge.paused = true;
    session.type = "cppdbg";
    await rejectsCode(inspection.inspect({ action: "threads" }), "DEBUG_INSPECTION_UNSUPPORTED");
    session.type = "emberprobe";
    const replacement = { ...session, id: "core-1" };
    const oldStack = await inspection.inspect({ action: "stack", threadId: 7 });
    bridge.sessions.clear();
    bridge.sessions.set(replacement.id, replacement);
    await rejectsCode(
        inspection.inspect({ action: "scopes", frame: oldStack.stackFrames[0].frame }),
        "DEBUG_INSPECTION_STALE"
    );
    bridge.sessions.set(session.id, session);
    await rejectsCode(inspection.inspect({ action: "threads" }), "DEBUG_SESSION_CONFLICT");
    bridge.sessions.delete(replacement.id);
    const routes = createAgentRoutes({
        _debugBridge: bridge,
        _rtosViewService: new RtosViewService(bridge, { isBackendUnsupported: () => true }),
        _samplingConfiguration: {
            assertAvailable() {
                throw Object.assign(new Error("Local probe-rs MCU is missing"), { code: "BACKEND_BLOCKED" });
            }
        }
    });
    await scenario("paused external GDB inspection uses DAP with an unconfigured local backend", async () => {
        session.configuration = { servertype: "external" };
        const result = await routes["debug.inspect"]({ action: "threads" });
        assert.equal(result.threads[0].id, threadId);
        assert.equal((await routes["rtos.snapshot"]({ includeStackUsage: false })).partial, true);
    });
    throwsCode(() => routes["rtos.snapshot"]({ includeStackUsage: "false" }), "DEBUG_INSPECTION_INVALID");
    assert.strictEqual((await routes["rtos.snapshot"]({ includeStackUsage: false })).partial, true);
    assert.strictEqual(calls.at(-1).params.includeStackUsage, false);

    bridge.dispose();
    {
        // Evaluate and raw memory reads share the paused-context checks and the handle table.
        const requests = [];
        const memory = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
        const target = {
            id: "core-1",
            type: "emberprobe",
            async customRequest(command, params) {
                requests.push({ command, params });
                if (command === "stackTrace") return { stackFrames: [{ id: 3, name: "main" }] };
                if (command === "threads") return { threads: [{ id: 1 }] };
                if (command === "evaluate")
                    return { result: "{x = 1}", type: "struct pos", variablesReference: 30, memoryReference: "0x2000" };
                if (command === "readMemory")
                    return {
                        address: params.memoryReference,
                        data: memory.subarray(0, params.count).toString("base64")
                    };
                throw new Error(`Unexpected DAP command ${command}`);
            }
        };
        const evaluationBridge = new DebugSessionBridge({ trackSessions: false });
        evaluationBridge.sessions.set(target.id, target);
        evaluationBridge.paused = true;
        evaluationBridge.stopEpoch = 4;
        const evaluation = new AgentDebugInspection(evaluationBridge);
        await scenario("Merge adjacent safe ranges and retain per-item results", async () => {
            const batch = await evaluation.readMemory({
                ranges: [
                    { address: 2, length: 2 },
                    { address: 0, length: 2 },
                    { address: 1, length: 1 }
                ]
            });
            assert.deepStrictEqual(
                batch.results.map((r) => r.hex),
                ["beef", "dead", "ad"]
            );
            assert.strictEqual(requests.length, 1);
            await assert.rejects(evaluation.readMemory({ ranges: [{ address: 0 }, { address: 0x40000000 }] }), {
                code: "MEMORY_REGION_NOT_ALLOWED"
            });
            await assert.rejects(evaluation.readMemory({ ranges: [{ address: 0, length: 4096 }, { address: 1 }] }), {
                code: "DEBUG_INSPECTION_INVALID"
            });
            assert.strictEqual(requests.length, 1);
            const r = await evaluation.evaluate({ expressions: ["sensor.pos", "reset()"] });
            assert.deepEqual(r.failedIndices, [1]);
            assert.equal(r.status, "partial");
            assert.equal((await evaluation.evaluate({ expressions: ["reset()"] })).status, "error");
            assert.strictEqual(r.results[1].error.code, "DEBUG_EXPRESSION_REJECTED");
            assert.strictEqual(requests.length, 2);
        });
        const value = await evaluation.evaluate({ expression: " sensor.pos " });
        assert.deepStrictEqual(requests.at(-1), {
            command: "evaluate",
            params: { expression: "sensor.pos", context: "hover" }
        });
        assert.strictEqual(value.result, "{x = 1}");
        assert.strictEqual(value.variablesReference, undefined, "DAP integers never reach the Agent");
        assert.match(value.reference, /^[0-9a-f-]{36}$/);
        assert.strictEqual(value.sessionId, "core-1");
        const frame = (await evaluation.inspect({ action: "stack", threadId: 1 })).stackFrames[0].frame;
        await evaluation.evaluate({ expression: "buf[2]", frame });
        assert.strictEqual(requests.at(-1).params.frameId, 3);
        const sent = requests.length;
        for (const expression of ["x = 1", "count++", "--count", "reset()", "f (1)"])
            await rejectsCode(evaluation.evaluate({ expression }), "DEBUG_EXPRESSION_REJECTED", expression);
        for (const expression of ["", "   ", 7, "x".repeat(1025)])
            await rejectsCode(evaluation.evaluate({ expression }), "DEBUG_INSPECTION_INVALID");
        assert.strictEqual(requests.length, sent, "rejected expressions never reach the debugger");

        const bytes = await evaluation.readMemory({ address: "0x20000000", length: 4 });
        assert.deepStrictEqual(requests.at(-1), {
            command: "readMemory",
            params: { memoryReference: "0x20000000", count: 4 }
        });
        assert.deepStrictEqual(
            { address: bytes.address, length: bytes.length, hex: bytes.hex, unreadableBytes: bytes.unreadableBytes },
            { address: "0x20000000", length: 4, hex: "deadbeef", unreadableBytes: 0 }
        );
        assert.strictEqual((await evaluation.readMemory({ address: 0x3ffffff8, length: 8 })).unreadableBytes, 4);
        assert.strictEqual((await evaluation.readMemory({ address: 0 })).length, 64, "default length");
        const before = requests.length;
        for (const [address, length] of [
            ["0x40020014", 4],
            [0x3ffffffd, 4],
            ["0xE000ED28", 4],
            ["0x60000000", 1]
        ])
            await assert.rejects(evaluation.readMemory({ address, length }), (error) => {
                assert.strictEqual(error.code, "MEMORY_REGION_NOT_ALLOWED");
                assert.strictEqual(error.details.limit, "0x3FFFFFFF");
                return true;
            });
        for (const params of [
            { address: "20000000" },
            { address: "0x123456789" },
            { address: -1 },
            { address: 1.5 },
            { address: "0x20000000", length: 0 },
            { address: "0x20000000", length: 4097 }
        ])
            await rejectsCode(evaluation.readMemory(params), "DEBUG_INSPECTION_INVALID");
        assert.strictEqual(requests.length, before, "refused reads never reach the debugger");
        evaluationBridge.paused = false;
        await rejectsCode(evaluation.readMemory({ address: "0x20000000" }), "TARGET_NOT_PAUSED");
        await rejectsCode(evaluation.evaluate({ expression: "x" }), "TARGET_NOT_PAUSED");
        evaluationBridge.dispose();
    }

    await scenario(
        "Multi-thread snapshot uses bridge.threadId, variables include pagination, and readRanges isolates errors",
        async () => {
            const multiBridge = new DebugSessionBridge({ trackSessions: false });
            const multiSession = {
                id: "multi-1",
                type: "emberprobe",
                async customRequest(command, params) {
                    if (command === "threads")
                        return {
                            threads: [
                                { id: 1, name: "IDLE" },
                                { id: 2, name: "Worker" }
                            ]
                        };
                    if (command === "stackTrace")
                        return { stackFrames: [{ id: 0, name: "worker_loop", line: 10 }], totalFrames: 3 };
                    if (command === "scopes")
                        return { scopes: [{ name: "Locals", presentationHint: "locals", variablesReference: 5 }] };
                    if (command === "variables")
                        return {
                            variables: [{ name: "x", value: "1", variablesReference: 0 }],
                            start: params.start,
                            total: 4,
                            hasMore: true,
                            nextStart: params.start + 1
                        };
                    if (command === "readMemory") {
                        const addr = parseInt(params.memoryReference, 16);
                        if (addr === 0x20000000 && params.count > 4) throw new Error("Unmapped page at 0x20000004");
                        if (addr === 0x20000004) throw new Error("Unmapped page at 0x20000004");
                        return { data: Buffer.from([1, 2, 3, 4]).subarray(0, params.count).toString("base64") };
                    }
                    throw new Error(`Unexpected ${command}`);
                }
            };
            multiBridge.sessions.set(multiSession.id, multiSession);
            multiBridge.paused = true;
            multiBridge.stopEpoch = 1;
            multiBridge.threadId = 2;
            const multi = new AgentDebugInspection(multiBridge);
            try {
                const snap = await multi.snapshot({ count: 1 });
                assert.strictEqual(snap.needsThread, undefined);
                assert.strictEqual(snap.threadId, 2);
                assert.strictEqual(snap.hasMore, true);
                assert.strictEqual(snap.nextStart, 1);
                assert.strictEqual(snap.localsTotal, 4);
                assert.strictEqual(snap.localsHasMore, true);
                assert.strictEqual(snap.localsNextStart, 1);

                const batch = await multi.readMemory({
                    ranges: [
                        { address: "0x20000000", length: 4 },
                        { address: "0x20000004", length: 4 }
                    ]
                });
                assert.strictEqual(batch.status, "partial");
                assert.strictEqual(batch.results[0].hex, "01020304");
                assert.strictEqual(batch.results[1].error.code, "MEMORY_READ_FAILED");

                await rejectsCode(multi.readMemory({ address: "0x60000000", length: 4 }), "MEMORY_REGION_NOT_ALLOWED");
                const { buildElf32 } = require("./helpers/elf-fixture");
                const memory = require("../src/elfSymbols").parseElfSections(
                    buildElf32({
                        sections: [{ name: ".ext", addr: 0x60000000, type: 1, flags: 2, data: Buffer.alloc(64) }]
                    })
                );
                const routes = require("../src/services/agentRoutes").createAgentRoutes({
                    _debugBridge: multiBridge,
                    readElfSymbols: () => ({ memory })
                });
                await rejectsCode(
                    routes["memory.read"]({ ranges: [{ address: "0x60000000", length: 4 }] }),
                    "MEMORY_REGION_NOT_ALLOWED"
                );
                await rejectsCode(multi.readMemory({ address: "0x60002000", length: 4 }), "MEMORY_REGION_NOT_ALLOWED");
                for (const expr of [
                    "(*fn)()",
                    "(foo)()",
                    "((void(*)(void))0x08001234)()",
                    "foo<int>()",
                    "fn_table[0]()"
                ]) {
                    await rejectsCode(multi.evaluate({ expression: expr }), "DEBUG_EXPRESSION_REJECTED", expr);
                }
            } finally {
                multiBridge.dispose();
            }
        }
    );
    console.log("Agent C++/RTOS inspection, pagination and stale context tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
