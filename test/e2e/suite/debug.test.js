"use strict";
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");
const vscode = require("vscode");

async function run() {
    const extension = vscode.extensions.getExtension("BakeSheep.emberprobe");
    await extension.activate();
    assert(!vscode.extensions.getExtension("marus25.cortex-debug"), "Cortex-Debug must not be installed");
    const provider = extension.exports.debugTestProvider;
    const folder = vscode.workspace.workspaceFolders[0];
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-dap-"));
    fs.writeFileSync(path.join(temp, "main.c"), "// simulated source\n".repeat(15));
    const suffix = process.platform === "win32" ? ".exe" : "";
    const fakeOpenOcd = path.join(temp, "bin", "openocd" + suffix);
    fs.mkdirSync(path.dirname(fakeOpenOcd), { recursive: true });
    fs.writeFileSync(fakeOpenOcd, "fixture");
    fs.chmodSync(fakeOpenOcd, 0o755);
    for (const file of ["interface/stlink.cfg", "target/stm32f1x.cfg"]) {
        const target = path.join(temp, "openocd", "scripts", file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "# fixture");
    }
    for (const name of ["objdump", "nm"]) {
        fs.writeFileSync(path.join(temp, name + suffix), "fixture");
        fs.chmodSync(path.join(temp, name + suffix), 0o755);
    }
    const originals = [];
    const replace = (owner, name, value) => {
        originals.push([owner, name, owner[name]]);
        owner[name] = value;
    };
    const keys = ["mcu.debugger", "mcu.mcuCore"];
    const saved = keys.map((key) => provider._context.workspaceState.get(key));
    const disposables = [];
    let session;
    let stopped = 0;
    let serverStops = 0;
    const dapEvents = [];
    const wait = async (predicate) => {
        const deadline = Date.now() + 15000;
        while (!predicate()) {
            assert(Date.now() < deadline, "Debug event timed out");
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    };
    try {
        await provider._context.workspaceState.update(keys[0], "stlink.cfg");
        await provider._context.workspaceState.update(keys[1], "stm32f1x.cfg");
        replace(provider, "_resolveOpenOcdPath", async () => fakeOpenOcd);
        replace(provider.debugLaunch, "startManagedServer", async () => {
            provider.debugLaunch.managedServer = {
                setSamplingEnabled() {},
                stop: async () => serverStops++,
                waitForIdle: async () => true
            };
            return { gdbTarget: "127.0.0.1:3333" };
        });
        replace(
            provider.debugLaunch,
            "adapterDescriptor",
            () =>
                new vscode.DebugAdapterExecutable(
                    process.execPath,
                    [path.join(extension.extensionPath, "test/fixtures/fake-debug-adapter.js")],
                    { env: { ELECTRON_RUN_AS_NODE: "1" } }
                )
        );
        disposables.push(
            vscode.debug.registerDebugAdapterTrackerFactory("emberprobe", {
                createDebugAdapterTracker() {
                    return {
                        onDidSendMessage: (message) => {
                            if (message.type === "event") dapEvents.push(message);
                            if (message.event === "stopped") stopped++;
                        }
                    };
                }
            })
        );
        disposables.push(
            vscode.debug.onDidStartDebugSession((s) => {
                if (s.type === "emberprobe") session = s;
            })
        );
        disposables.push(
            vscode.debug.onDidTerminateDebugSession((s) => {
                if (s === session) session = null;
            })
        );
        const started = await vscode.debug.startDebugging(folder, {
            type: "emberprobe",
            request: "launch",
            name: "EmberProbe hardware-free E2E",
            executable: __filename,
            cwd: temp,
            gdbPath: process.execPath,
            objdumpPath: path.join(temp, "objdump" + suffix)
        });
        assert(started);
        await wait(() => session && stopped > 0);
        await wait(() => provider._debugBridge.paused);
        const inspect = (params) => provider._agentService.call("debug.inspect", params);
        const agentThreads = await inspect({ action: "threads" });
        const snapshot = await provider._agentService.call("debug.snapshot", { threadId: agentThreads.threads[0].id });
        assert.match(snapshot.locals.find((variable) => variable.name === "numbers").value, /vector length 205/);
        const agentStack = await inspect({ action: "stack", threadId: agentThreads.threads[0].id });
        const agentScopes = await inspect({ action: "scopes", frame: agentStack.stackFrames[0].frame });
        const locals = agentScopes.scopes.find((scope) => scope.name === "Locals & Arguments");
        const agentLocals = await inspect({ action: "variables", reference: locals.reference });
        const agentVector = agentLocals.variables.find((variable) => variable.name === "numbers");
        assert.match(agentVector.value, /vector length 205/);
        const agentPage = await inspect({
            action: "variables",
            reference: agentVector.reference,
            start: 100,
            count: 2
        });
        assert.strictEqual(agentPage.variables[0].name, "[100]");
        assert.strictEqual(agentPage.variables.length, 2);
        const threads = await session.customRequest("threads", {});
        assert.strictEqual(threads.threads[0].id, 1);
        const stack = await session.customRequest("stackTrace", { threadId: 1 });
        assert.strictEqual(stack.stackFrames[0].name, "main");
        const result = await session.customRequest("evaluate", {
            expression: "counter",
            frameId: stack.stackFrames[0].id
        });
        assert.strictEqual(result.result, "3");
        const scopes = await session.customRequest("scopes", { frameId: stack.stackFrames[0].id });
        const localScope = scopes.scopes.find((scope) => scope.name === "Locals & Arguments");
        await session.customRequest("variables", { variablesReference: localScope.variablesReference });
        const dataInfo = await session.customRequest("dataBreakpointInfo", {
            variablesReference: localScope.variablesReference,
            name: "counter"
        });
        assert(dataInfo.dataId, dataInfo.description);
        assert.deepStrictEqual(dataInfo.accessTypes, ["write", "read", "readWrite"]);
        assert.strictEqual(dataInfo.canPersist, false);
        const dataPoints = await session.customRequest("setDataBreakpoints", {
            breakpoints: [{ dataId: dataInfo.dataId, accessType: "write" }]
        });
        assert(dataPoints.breakpoints[0].verified, dataPoints.breakpoints[0].message);
        const beforeDataStop = stopped;
        await session.customRequest("continue", { threadId: 1 });
        await wait(() => stopped > beforeDataStop);
        const dataStop = dapEvents.findLast((event) => event.event === "stopped");
        assert.strictEqual(dataStop.body.reason, "data breakpoint");
        assert.deepStrictEqual(dataStop.body.hitBreakpointIds, [dataPoints.breakpoints[0].id]);
        assert.match(dataStop.body.text, /3/);
        assert.match(dataStop.body.text, /4/);
        const sidebarInfo = await session.customRequest("emberprobe.sidebarDataBreakpoints", {
            action: "info",
            name: "counter"
        });
        const sidebarPoints = await session.customRequest("emberprobe.sidebarDataBreakpoints", {
            action: "add",
            name: "counter",
            dataId: sidebarInfo.info.dataId,
            accessType: "read",
            generation: sidebarInfo.generation
        });
        assert.strictEqual(sidebarPoints.entries[0].verified, true);
        assert.deepStrictEqual(await session.customRequest("setDataBreakpoints", { breakpoints: [] }), {
            breakpoints: []
        });
        const sidebarAfterNativeClear = await session.customRequest("emberprobe.sidebarDataBreakpoints", {
            action: "list"
        });
        assert.strictEqual(sidebarAfterNativeClear.entries[0].verified, true);
        const sidebarCleared = await session.customRequest("emberprobe.sidebarDataBreakpoints", {
            action: "remove",
            id: sidebarAfterNativeClear.entries[0].id,
            generation: sidebarAfterNativeClear.generation
        });
        assert.deepStrictEqual(sidebarCleared.entries, []);
        const afterDataStack = await session.customRequest("stackTrace", { threadId: 1 });
        const vector = await session.customRequest("evaluate", {
            expression: "numbers",
            frameId: afterDataStack.stackFrames[0].id
        });
        assert.match(vector.result, /vector length 205/);
        assert.strictEqual(vector.indexedVariables, 205);
        assert(vector.variablesReference > 0);
        const first = await session.customRequest("variables", { variablesReference: vector.variablesReference });
        assert.strictEqual(first.variables.length, 101);
        const nextPage = first.variables.at(-1).variablesReference;
        const second = await session.customRequest("variables", { variablesReference: nextPage });
        assert.strictEqual(second.variables[0].name, "[100]");
        const assigned = await session.customRequest("setVariable", {
            variablesReference: nextPage,
            name: "[100]",
            value: "77"
        });
        assert.strictEqual(assigned.value, "77");
        const refreshed = await session.customRequest("variables", {
            variablesReference: vector.variablesReference,
            start: 100,
            count: 1
        });
        assert.strictEqual(refreshed.variables[0].value, "77");
        await assert.rejects(inspect({ action: "variables", reference: agentVector.reference }), {
            code: "DEBUG_INSPECTION_STALE"
        });
        const consoleFrames = await inspect({ action: "stack", threadId: 1 });
        const cli = session.customRequest("evaluate", { context: "repl", expression: "bt" });
        await wait(() => provider._debugBridge.replBusy);
        await assert.rejects(inspect({ action: "threads" }), { code: "DEBUG_CONTROL_BUSY" });
        assert(provider._debugBridge.paused, "a query does not report running");
        assert.deepStrictEqual(await cli, { result: "", variablesReference: 0 });
        await wait(() => !provider._debugBridge.replBusy);
        assert.strictEqual(
            dapEvents.filter((event) => event.event === "output" && event.body.output.includes("#0 main")).length,
            1
        );
        await assert.rejects(inspect({ action: "scopes", frame: consoleFrames.stackFrames[0].frame }), {
            code: "DEBUG_INSPECTION_STALE"
        });
        await assert.rejects(session.customRequest("variables", { variablesReference: nextPage }));
        await assert.rejects(session.customRequest("evaluate", { context: "repl", expression: "undefined-command" }));
        assert(
            !dapEvents.some(
                (event) =>
                    event.event === "output" && event.body.output.includes("Undefined command: undefined-command")
            ),
            "GDB log errors must not duplicate the DAP evaluation error"
        );
        await wait(() => !provider._debugBridge.replBusy);
        assert(provider._debugBridge.paused);
        const eventStart = dapEvents.length;
        await session.customRequest("evaluate", { context: "repl", expression: "next" });
        assert(provider._debugBridge.paused, "a stop preceding the CLI response remains paused");
        assert.deepStrictEqual(
            dapEvents
                .slice(eventStart)
                .filter((event) => ["continued", "stopped"].includes(event.event))
                .map((event) => event.event),
            ["continued", "stopped"]
        );
        const beforeContinue = stopped;
        await session.customRequest("continue", { threadId: 1 });
        await wait(() => stopped > beforeContinue);
        await assert.rejects(session.customRequest("variables", { variablesReference: nextPage }));
        await vscode.debug.stopDebugging(session);
        await wait(() => !session && serverStops === 1);
        assert(!provider.debugLaunch.managedServer);
        console.log("✓ independent EmberProbe F5 over real DAP: dynamic C++ paging, writes and stale handles");
    } finally {
        if (session) await vscode.debug.stopDebugging(session);
        for (const disposable of disposables) disposable.dispose();
        for (const [owner, name, value] of originals) owner[name] = value;
        for (let i = 0; i < keys.length; i++) await provider._context.workspaceState.update(keys[i], saved[i]);
        fs.rmSync(temp, { recursive: true, force: true });
    }
}
module.exports = { run };
