"use strict";

const assert = require("assert");
const { assertFields, rejectsCode } = require("./helpers/assertions");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DebugSessionBridge } = require("../src/services/debugSessionBridge");
const { DebugControlService } = require("../src/services/debugControlService");

class Position {
    constructor(line, character) {
        this.line = line;
        this.character = character;
    }
}
class Location {
    constructor(uri, position) {
        this.uri = uri;
        this.range = { start: position };
    }
}
class SourceBreakpoint {
    constructor(location, enabled = true, condition, hitCondition, logMessage) {
        Object.assign(this, { location, enabled, condition, hitCondition, logMessage });
    }
}
class FunctionBreakpoint {
    constructor(functionName, enabled = true, condition, hitCondition, logMessage) {
        Object.assign(this, { functionName, enabled, condition, hitCondition, logMessage });
    }
}

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-debug-control-"));
    try {
        const source = path.join(root, "main.c");
        fs.writeFileSync(source, "int main(void) { return 0; }\n");
        const bridge = new DebugSessionBridge({ onStatus() {} });
        const requests = [];
        const session = {
            id: "debug-1",
            type: "emberprobe",
            name: "Test debug",
            workspaceFolder: { uri: { fsPath: root, toString: () => `file://${root}` } },
            configuration: { name: "Test debug" },
            async customRequest(command, args) {
                requests.push({ command, args });
                if (command === "threads") return { threads: [{ id: 7, name: "main" }] };
                if (command === "pause") {
                    bridge.handleMessage(session, {
                        type: "event",
                        event: "stopped",
                        body: { reason: "pause", threadId: args.threadId }
                    });
                    return {};
                }
                if (command === "continue") {
                    bridge.handleMessage(session, {
                        type: "event",
                        event: "continued",
                        body: { threadId: args.threadId }
                    });
                    return {};
                }
                if (["next", "stepIn", "stepOut"].includes(command)) {
                    bridge.handleMessage(session, {
                        type: "event",
                        event: "continued",
                        body: { threadId: args.threadId }
                    });
                    bridge.handleMessage(session, {
                        type: "event",
                        event: "stopped",
                        body: { reason: "step", threadId: args.threadId }
                    });
                    return {};
                }
                if (command === "restart") {
                    bridge.handleMessage(session, { type: "event", event: "continued", body: { threadId: 7 } });
                    return {};
                }
                throw new Error(`unexpected request ${command}`);
            },
            async getDebugProtocolBreakpoint(breakpoint) {
                return { verified: true, line: breakpoint.location ? 4 : undefined };
            }
        };
        bridge.setWorkspace(session.workspaceFolder);
        bridge.attach(session);
        bridge.handleMessage(session, {
            type: "response",
            command: "initialize",
            success: true,
            body: {
                supportsReadMemoryRequest: true,
                supportsWriteMemoryRequest: true,
                supportsRestartRequest: true,
                supportsFunctionBreakpoints: true
            }
        });

        const breakpoints = [];
        const vscode = {
            Position,
            Location,
            SourceBreakpoint,
            FunctionBreakpoint,
            Uri: { file: (fsPath) => ({ fsPath }) },
            debug: {
                breakpoints,
                addBreakpoints(items) {
                    breakpoints.push(...items);
                },
                removeBreakpoints(items) {
                    for (const item of items) {
                        const index = breakpoints.indexOf(item);
                        if (index >= 0) breakpoints.splice(index, 1);
                    }
                },
                async stopDebugging(target) {
                    bridge.detach(target);
                    return true;
                }
            }
        };
        const service = new DebugControlService({
            vscode,
            debugBridge: bridge,
            workspaceProvider: () => root,
            startDebug: async () => true
        });

        assert.strictEqual(service.status().state, "running");
        const paused = await service.control({ action: "pause" });
        assert.strictEqual(paused.status.state, "paused");
        assert.strictEqual(paused.threadId, 7);
        assert.strictEqual(service.status().reason, "pause");
        const stepped = await service.control({ action: "stepOver" });
        assertFields(stepped.status, { state: "paused", reason: "step" });
        await service.control({ action: "stepIn" });
        await service.control({ action: "stepOut" });
        const continued = await service.control({ action: "continue" });
        assert.strictEqual(continued.status.state, "running");
        await rejectsCode(() => service.control({ action: "continue" }), "TARGET_NOT_PAUSED");
        const restarted = await service.control({ action: "restart" });
        assert.strictEqual(restarted.status.state, "running");
        assert(requests.some((item) => item.command === "restart"));

        await service.updateBreakpoints({ action: "add", type: "source", file: "main.c", line: 4 });
        await service.updateBreakpoints({ action: "add", type: "source", file: "main.c", line: 4 });
        assert.strictEqual(breakpoints.length, 1, "adding an existing source breakpoint should be idempotent");
        const changed = await service.updateBreakpoints({ action: "add", type: "function", function: "main" });
        assert.deepEqual(
            changed.breakpoints.map((item) => item.function),
            ["main"]
        );
        assert.strictEqual(breakpoints.length, 2);
        const listed = await service.listBreakpoints();
        assertFields(listed.breakpoints[0], { line: 4, verified: true });
        assert.strictEqual(listed.breakpoints[1].function, "main");
        await service.updateBreakpoints({ action: "disable", type: "source", file: source, line: 4 });
        assert.strictEqual(breakpoints.find((item) => item.location).enabled, false);
        await service.updateBreakpoints({ action: "enable", type: "source", file: source, line: 4 });
        assert.strictEqual(breakpoints.find((item) => item.location).enabled, true);
        await service.updateBreakpoints({ action: "remove", type: "function", function: "main" });
        assert.strictEqual(breakpoints.length, 1);
        await rejectsCode(
            () => service.updateBreakpoints({ action: "add", type: "source", file: "../outside.c", line: 1 }),
            "BREAKPOINT_PATH_OUTSIDE_WORKSPACE"
        );
        {
            // VS Code reports c:\… for a breakpoint the Agent asked for as C:\…; only the drive letter folds.
            const at = (file, platform) =>
                new DebugControlService({
                    vscode,
                    debugBridge: bridge,
                    workspaceProvider: () => root,
                    platform
                })._matches(new SourceBreakpoint(new Location({ fsPath: file }, new Position(3, 0))), {
                    type: "source",
                    file: "C:\\proj\\src\\main.c",
                    line: 4,
                    column: 1
                });
            assert.strictEqual(at("c:\\proj\\src\\main.c", "win32"), true);
            assert.strictEqual(at("c:/proj/src/main.c", "win32"), true);
            assert.strictEqual(at("c:\\proj\\src\\Main.c", "win32"), false, "path components stay case-sensitive");
            assert.strictEqual(at("c:\\proj\\src\\main.c", "linux"), false);
        }

        const { scenario } = require("./helpers/scenario");
        await scenario("Ending the session makes no assumption about the target state", async () => {
            const stopped = await service.control({ action: "stop" });
            assert.strictEqual(stopped.status.state, "none");
            assert.strictEqual(stopped.targetState, "unknown");
        });
        bridge.dispose();

        const startBridge = new DebugSessionBridge({ onStatus() {} });
        const startService = new DebugControlService({
            vscode,
            debugBridge: startBridge,
            workspaceProvider: () => root,
            startDebug: async () => {
                startBridge.attach(session);
                return true;
            }
        });
        const started = await startService.start();
        assert.strictEqual(started.alreadyActive, false);
        assert.strictEqual(started.status.state, "running");
        assert.strictEqual((await startService.start()).alreadyActive, true);
        startBridge.dispose();

        // attach forwards to the launcher, waits past the transient "running" state for the initial stop,
        // and reports whether the ELF matches the programmed firmware
        const attachBridge = new DebugSessionBridge({ onStatus() {} });
        const startOptions = [];
        const attachService = new DebugControlService({
            vscode,
            debugBridge: attachBridge,
            workspaceProvider: () => root,
            startDebug: async (options) => {
                startOptions.push(options);
                attachBridge.attach(session);
                setImmediate(() =>
                    attachBridge.handleMessage(session, {
                        type: "event",
                        event: "stopped",
                        body: { reason: "pause", threadId: 1 }
                    })
                );
                return true;
            },
            firmwareConsistency: async () => ({
                firmwareConsistency: { status: "mismatch" },
                warnings: [{ code: "ELF_TARGET_MISMATCH" }]
            })
        });
        await rejectsCode(attachService.start({ attach: "yes" }), "INVALID_DEBUG_START");
        assert.strictEqual(startOptions.length, 0);
        const attached = await attachService.start({ attach: true });
        assert.deepStrictEqual(startOptions, [{ attach: true }]);
        assert.strictEqual(attached.mode, "attach");
        assert.strictEqual(attached.status.state, "paused");
        assert.strictEqual(attached.status.paused, true);
        assert.strictEqual(attached.status.reason, "pause");
        assert.strictEqual(attached.firmwareConsistency.status, "mismatch");
        assert.strictEqual(attached.warnings[0].code, "ELF_TARGET_MISMATCH");
        attachBridge.dispose();

        // attach fails fast if the session exits before halting or enters conflict while settling
        const exitingBridge = new DebugSessionBridge({ onStatus() {} });
        const exitingAttach = new DebugControlService({
            vscode,
            debugBridge: exitingBridge,
            workspaceProvider: () => root,
            startDebug: async () => {
                exitingBridge.attach(session);
                setImmediate(() => exitingBridge.detach(session));
                return true;
            }
        });
        await assert.rejects(() => exitingAttach.start({ attach: true }), { code: "DEBUG_START_FAILED" });
        exitingBridge.dispose();

        const settlingConflictBridge = new DebugSessionBridge({ onStatus() {} });
        const settlingConflictAttach = new DebugControlService({
            vscode,
            debugBridge: settlingConflictBridge,
            workspaceProvider: () => root,
            startDebug: async () => {
                settlingConflictBridge.attach(session);
                setImmediate(() => settlingConflictBridge.attach({ ...session, id: "debug-2" }));
                return true;
            }
        });
        await assert.rejects(() => settlingConflictAttach.start({ attach: true }), { code: "DEBUG_SESSION_CONFLICT" });
        settlingConflictBridge.dispose();

        const conflict = new DebugSessionBridge({ onStatus() {} });
        conflict.attach(session);
        conflict.attach({ ...session, id: "debug-2" });
        const conflictService = new DebugControlService({
            vscode,
            debugBridge: conflict,
            workspaceProvider: () => root
        });
        await rejectsCode(() => conflictService.control({ action: "pause" }), "DEBUG_SESSION_CONFLICT");
        conflict.dispose();

        const eventFirstBridge = new DebugSessionBridge({ onStatus() {}, controlTimeoutMs: 30 });
        const eventFirstSession = {
            ...session,
            id: "event-first",
            async customRequest(command, args) {
                if (command === "restart") {
                    eventFirstBridge.handleMessage(eventFirstSession, {
                        type: "event",
                        event: "continued",
                        body: { threadId: args.threadId || 7 }
                    });
                    return new Promise(() => {});
                }
                throw new Error(`unexpected request ${command}`);
            }
        };
        eventFirstBridge.setWorkspace(eventFirstSession.workspaceFolder);
        eventFirstBridge.attach(eventFirstSession);
        eventFirstBridge.handleMessage(eventFirstSession, {
            type: "response",
            command: "initialize",
            body: { supportsRestartRequest: true }
        });
        const eventConfirmedRestart = await eventFirstBridge.control("restart", 7);
        assert.strictEqual(eventConfirmedRestart.status.state, "running");
        assert.ok(
            eventConfirmedRestart.status.epoch > eventConfirmedRestart.before.epoch,
            "a conclusive state event must complete restart even when customRequest never settles"
        );
        eventFirstBridge.dispose();

        await scenario("Control timeout invalidates paused access until another stop", async () => {
            const clock = new (require("./helpers/fake-clock").FakeClock)();
            const b = new DebugSessionBridge({
                onStatus() {},
                controlTimeoutMs: 50,
                schedule: clock.schedule,
                cancel: clock.cancel
            });
            const s = {
                ...session,
                id: "timeout",
                type: "emberprobe",
                async customRequest(command) {
                    if (command === "threads") return { threads: [{ id: 7 }] };
                    if (command === "stackTrace") return { stackFrames: [{ id: 11 }] };
                    b.handleRequest(s, { type: "request", command, seq: 10 });
                    return {};
                }
            };
            b.setWorkspace(s.workspaceFolder);
            b.attach(s);
            const stopped = () =>
                b.handleMessage(s, { type: "event", event: "stopped", body: { reason: "pause", threadId: 7 } });
            b.capabilities.read = true;
            stopped();
            const inspection = new (require("../src/services/agentDebugInspection").AgentDebugInspection)(b);
            const frame = (await inspection.inspect({ action: "stack", threadId: 7 })).stackFrames[0].frame;
            const epoch = b.stopEpoch;
            const res = assert.rejects(b.control("continue", 7), { code: "DEBUG_CONTROL_TIMEOUT" });
            await clock.advance(55);
            await res;
            assert.ok(b.stopEpoch > epoch);
            assert.throws(() => b.assertPausedAccess(), { code: "TARGET_NOT_PAUSED" });
            stopped();
            b.assertPausedAccess();
            await assert.rejects(inspection.inspect({ action: "scopes", frame }), { code: "DEBUG_INSPECTION_STALE" });
            b.dispose();
        });
        const pressureBridge = new DebugSessionBridge({ onStatus() {}, controlTimeoutMs: 30 });
        const pressureSession = {
            ...session,
            id: "pressure",
            async customRequest(command, args) {
                if (command === "pause") {
                    setImmediate(() =>
                        pressureBridge.handleMessage(pressureSession, {
                            type: "event",
                            event: "stopped",
                            body: { reason: "pause", threadId: args.threadId }
                        })
                    );
                    return new Promise(() => {});
                }
                if (command === "next") {
                    setImmediate(() =>
                        pressureBridge.handleMessage(pressureSession, {
                            type: "event",
                            event: "continued",
                            body: { threadId: args.threadId }
                        })
                    );
                    return new Promise(() => {});
                }
                throw new Error(`unexpected request ${command}`);
            }
        };
        pressureBridge.setWorkspace(pressureSession.workspaceFolder);
        pressureBridge.attach(pressureSession);
        const firstPause = pressureBridge.control("pause", 7);
        await assert.rejects(
            () => pressureBridge.control("pause", 7),
            (error) => error.code === "DEBUG_CONTROL_BUSY" && error.details.activeAction === "pause"
        );
        assert.strictEqual((await firstPause).status.state, "paused");
        await assert.rejects(
            () => pressureBridge.control("stepOver", 7),
            (error) =>
                error.code === "DEBUG_CONTROL_TIMEOUT" &&
                error.details.action === "stepOver" &&
                error.details.status.state === "running"
        );
        pressureBridge.dispose();

        const rejectedBridge = new DebugSessionBridge({ onStatus() {}, controlTimeoutMs: 1000 });
        const rejectedSession = {
            ...session,
            id: "rejected",
            async customRequest() {
                throw new Error("adapter rejected request");
            }
        };
        rejectedBridge.setWorkspace(rejectedSession.workspaceFolder);
        rejectedBridge.attach(rejectedSession);
        await assert.rejects(() => rejectedBridge.control("pause", 7), /adapter rejected request/);
        assert.strictEqual(rejectedBridge.stateWaiters.size, 0, "a rejected DAP request must cancel its state waiter");
        rejectedBridge.dispose();

        const rtosBridge = new DebugSessionBridge({ onStatus() {}, controlTimeoutMs: 1000 });
        const isRtos = (configuration) => rtosBridge.isRtosSession({ configuration });
        assert.strictEqual(isRtos({ rtos: "FreeRTOS" }), true);
        assert.strictEqual(isRtos({ rtos: " FreeRTOS " }), true);
        assert.strictEqual(isRtos({ rtos: "none" }), false);
        assert.strictEqual(isRtos({ rtos: "NONE" }), false);
        assert.strictEqual(isRtos({ rtos: "" }), false);
        assert.strictEqual(isRtos({}), false);
        assert.strictEqual(rtosBridge.isRtosSession(null), false);
        let tasks = [
            { id: 7, name: "IDLE" },
            { id: 9, name: "blink" }
        ];
        let threadQueries = 0;
        const pinned = [];
        const rtosSession = {
            ...session,
            id: "rtos",
            configuration: { name: "RTOS", rtos: "FreeRTOS" },
            async customRequest(command, args) {
                if (command === "threads") {
                    threadQueries++;
                    return { threads: tasks };
                }
                if (command === "next") {
                    pinned.push(args.threadId);
                    rtosBridge.handleMessage(rtosSession, {
                        type: "event",
                        event: "stopped",
                        body: { reason: "step", threadId: args.threadId }
                    });
                    return {};
                }
                throw new Error(`unexpected request ${command}`);
            }
        };
        rtosBridge.setWorkspace(rtosSession.workspaceFolder);
        rtosBridge.attach(rtosSession);
        rtosBridge.handleMessage(rtosSession, {
            type: "event",
            event: "stopped",
            body: { reason: "breakpoint", threadId: 7 }
        });
        assert.strictEqual(rtosBridge.threadId, 7);
        // Task 7 is deleted while the target is stopped on it.
        tasks = [{ id: 9, name: "blink" }];
        const reconciled = await rtosBridge.control("stepOver");
        assert.strictEqual(reconciled.threadId, 9, "the cached task id is reconciled against the live list");
        assert.deepStrictEqual(pinned, [9], "the adapter is told which task to step");
        assert.strictEqual(rtosBridge.threadId, 9);
        assert.strictEqual(threadQueries, 1, "reconciliation costs exactly one threads request");
        rtosBridge.handleMessage(rtosSession, {
            type: "event",
            event: "thread",
            body: { reason: "exited", threadId: 9 }
        });
        assert.strictEqual(rtosBridge.threadId, null, "a task-exit event clears the cached id");
        tasks = [];
        await rejectsCode(() => rtosBridge.control("stepOver"), "DEBUG_THREAD_NOT_FOUND");
        // The stopped task wins over a lower live id.
        tasks = [
            { id: 3, name: "low" },
            { id: 9, name: "blink" }
        ];
        rtosBridge.handleMessage(rtosSession, {
            type: "event",
            event: "stopped",
            body: { reason: "breakpoint", threadId: 9 }
        });
        const pinnedBeforeRejected = pinned.length;
        await rejectsCode(() => rtosBridge.control("stepOver", 7), "DEBUG_TASK_EXITED");
        assert.strictEqual(pinned.length, pinnedBeforeRejected, "an explicit exited task must not step another task");
        const before = threadQueries;
        assert.strictEqual((await rtosBridge.control("stepOver")).threadId, 9);
        assert.strictEqual(threadQueries, before + 1, "a paused RTOS session reconciles before every control action");
        rtosBridge.dispose();

        const plainBridge = new DebugSessionBridge({ onStatus() {}, controlTimeoutMs: 1000 });
        let plainQueries = 0;
        const plainSession = {
            ...session,
            id: "plain",
            async customRequest(command, args) {
                if (command === "threads") {
                    plainQueries++;
                    return { threads: [{ id: 7, name: "main" }] };
                }
                if (command === "next") {
                    plainBridge.handleMessage(plainSession, {
                        type: "event",
                        event: "stopped",
                        body: { reason: "step", threadId: args.threadId }
                    });
                    return {};
                }
                throw new Error(`unexpected request ${command}`);
            }
        };
        plainBridge.setWorkspace(plainSession.workspaceFolder);
        plainBridge.attach(plainSession);
        plainBridge.handleMessage(plainSession, {
            type: "event",
            event: "stopped",
            body: { reason: "breakpoint", threadId: 7 }
        });
        assert.strictEqual((await plainBridge.control("stepOver")).threadId, 7);
        assert.strictEqual(plainQueries, 0, "a non-RTOS session keeps the zero-round-trip path");
        plainBridge.dispose();

        // Reject source breakpoints whose symlink target escapes the workspace.
        const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-dbg-outside-"));
        try {
            const outsideFile = path.join(outsideDir, "secret.c");
            fs.writeFileSync(outsideFile, "int secret = 1;\n");
            const linkPath = path.join(root, "escaped.c");
            let linked = false;
            try {
                fs.symlinkSync(outsideFile, linkPath);
                linked = true;
            } catch {
                linked = false;
            }
            if (linked) {
                await rejectsCode(
                    () =>
                        service.updateBreakpoints({
                            action: "add",
                            type: "source",
                            file: "escaped.c",
                            line: 1
                        }),
                    "BREAKPOINT_PATH_OUTSIDE_WORKSPACE"
                );
            }
        } finally {
            fs.rmSync(outsideDir, { recursive: true, force: true });
        }

        // Function breakpoint verification falls back to emberprobe.listBreakpoints when VS Code returns undefined,
        // and line-only remove matches editor breakpoints that carry a non-zero column.
        const fallbackBridge = new DebugSessionBridge({ onStatus() {} });
        const fallbackSession = {
            ...session,
            id: "bp-fallback",
            type: "emberprobe",
            getDebugProtocolBreakpoint: async () => undefined,
            customRequest: async (command) => {
                if (command === "emberprobe.listBreakpoints") {
                    return {
                        source: [],
                        functions: [{ function: "lab_entry", verified: true, line: 12 }]
                    };
                }
                return {};
            }
        };
        fallbackBridge.setWorkspace(fallbackSession.workspaceFolder);
        fallbackBridge.attach(fallbackSession);
        const fallbackService = new DebugControlService({
            vscode,
            debugBridge: fallbackBridge,
            workspaceProvider: () => root
        });
        try {
            await fallbackService.updateBreakpoints({ action: "add", type: "function", function: "lab_entry" });
            const listed = await fallbackService.listBreakpoints();
            const fnBp = listed.breakpoints.find((b) => b.type === "function" && b.function === "lab_entry");
            assert.strictEqual(fnBp?.verified, true, "adapter fallback populates function breakpoint verified");

            fs.writeFileSync(path.join(root, "col_test.c"), "int main(void) { return 0; }\n");
            await fallbackService.updateBreakpoints({
                action: "add",
                type: "source",
                file: "col_test.c",
                line: 20,
                column: 5
            });
            await scenario(
                "Line-wide toggles retain columns and ambiguous edits leave both entries intact",
                async () => {
                    const line = { type: "source", file: "col_test.c", line: 20 };
                    await fallbackService.updateBreakpoints({ ...line, action: "add", column: 9, condition: "i" });
                    for (const action of ["disable", "enable"]) {
                        const result = await fallbackService.updateBreakpoints({ ...line, action });
                        assert.deepStrictEqual(
                            result.breakpoints.filter((b) => b.line === 20).map((b) => b.column),
                            [5, 9]
                        );
                    }
                    await assert.rejects(
                        fallbackService.updateBreakpoints({ ...line, action: "add", condition: "x" }),
                        { code: "INVALID_BREAKPOINT" }
                    );
                }
            );
            await fallbackService.updateBreakpoints({ action: "remove", type: "source", file: "col_test.c", line: 20 });
            const afterRemove = await fallbackService.listBreakpoints();
            assert(
                !afterRemove.breakpoints.some((b) => b.type === "source" && b.line === 20),
                "line-only remove deletes column-qualified editor breakpoints"
            );
        } finally {
            fallbackBridge.dispose();
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
    console.log("Debug control tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
