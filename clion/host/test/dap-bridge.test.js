"use strict";

const assert = require("assert");
const path = require("path");
const fs = require("fs");
const { scenario } = require("../../../test/helpers/scenario");
const { waitFor } = require("../../../test/helpers/wait");
const { DebugBridge } = require("../debug-bridge");
const { createVscodeShim, DebugAdapterExecutable, Uri } = require("../vscode-shim");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const MOCK_DAP = path.join(__dirname, "fixtures", "mock-dap.js");

async function testDapBridgeLifecycleAndIsolation() {
    const rpcNotifications = [];
    const fakeRpc = {
        notify(method, params) {
            rpcNotifications.push({ method, params });
        },
        request: async () => undefined
    };

    const bridge = new DebugBridge({ rpc: fakeRpc, disconnectTimeoutMs: 1500 });
    const trace = [];
    let startedSession = null;
    let terminatedSession = null;

    bridge.registerDebugConfigurationProvider("emberprobe", {
        resolveDebugConfigurationWithSubstitutedVariables: async (_folder, config) => {
            trace.push("resolve");
            return { ...config, resolved: true };
        }
    });
    bridge.registerDebugAdapterDescriptorFactory("emberprobe", {
        createDebugAdapterDescriptor: () => {
            trace.push("descriptor");
            return new DebugAdapterExecutable(process.execPath, [MOCK_DAP]);
        }
    });
    bridge.registerDebugAdapterTrackerFactory("emberprobe", {
        createDebugAdapterTracker: () => {
            trace.push("tracker");
            return {
                onWillReceiveMessage: (msg) => trace.push(`in:${msg.command}`),
                onDidSendMessage: (msg) => trace.push(`out:${msg.type}:${msg.command || msg.event}`),
                onExit: () => trace.push("exit")
            };
        }
    });
    bridge.onDidStartDebugSession((s) => {
        startedSession = s;
    });
    bridge.onDidTerminateDebugSession((s) => {
        terminatedSession = s;
    });

    const folder = { uri: Uri.file(REPO_ROOT), name: "repo", index: 0 };
    const started = await bridge.startDebugging(folder, { type: "emberprobe", request: "launch", name: "Test" });
    assert.strictEqual(started, true);
    assert.ok(startedSession);
    assert.strictEqual(startedSession.configuration.resolved, true);

    // Internal customRequest goes directly through the adapter without colliding with external seq 1.
    const internalThreads = await startedSession.customRequest("threads", {});
    assert.deepStrictEqual(internalThreads, { threads: [{ id: 1, name: "main" }] });

    // External DAP request with seq=1 must receive response with request_seq=1 via RPC notification.
    const sent = await bridge.sendDapMessage(startedSession.id, {
        seq: 1,
        type: "request",
        command: "initialize",
        arguments: {}
    });
    assert.strictEqual(sent.ok, true);

    await waitFor(
        () => rpcNotifications.some((n) => n.method === "debug.dapMessage" && n.params.message.event === "initialized"),
        "Expected initialized event"
    );
    assert.ok(trace.includes("out:event:emberprobe.firmwareConsistency"));
    const initResp = rpcNotifications.find(
        (n) =>
            n.method === "debug.dapMessage" &&
            n.params.message.type === "response" &&
            n.params.message.command === "initialize"
    );
    assert.ok(initResp, "Expected initialize response forwarded to RPC");
    assert.strictEqual(initResp.params.message.request_seq, 1, "External seq must be preserved");
    assert.ok(
        rpcNotifications.some((n) => n.method === "debug.dapMessage" && n.params.message.event === "initialized"),
        "Expected initialized event forwarded to RPC"
    );

    const bpResult = bridge.syncLineBreakpoints("/tmp/main.c", [{ line: 12, enabled: true }]);
    assert.strictEqual(bpResult.count, 1);
    assert.strictEqual(bridge.breakpoints.length, 1);

    await scenario("Concurrent stops both wait for adapter termination", async () => {
        const stopping = bridge.stopDebugging(startedSession);
        await bridge.stopById(startedSession.id);
        assert.ok(terminatedSession);
        await stopping;
        assert.strictEqual(trace.filter((entry) => entry === "in:disconnect").length, 1);
    });
    assert.ok(terminatedSession);
    assert.strictEqual(terminatedSession.id, startedSession.id);
    assert.ok(trace.includes("resolve"));
    assert.ok(trace.includes("descriptor"));
    assert.ok(trace.includes("tracker"));
    assert.ok(trace.includes("exit"));
    assert.ok(rpcNotifications.some((n) => n.method === "debug.sessionStarted"));
    assert.ok(rpcNotifications.some((n) => n.method === "debug.sessionTerminated"));

    await bridge.dispose();
}

async function testCmakeBuildProxy() {
    const preFlashBuild = require(path.join(REPO_ROOT, "src", "services", "preFlashBuild.js"));

    const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "ep-build-"));
    const dir = path.join(root, "cmake-build-release");
    const elfPath = path.join(dir, "bin", "app.elf");
    try {
        for (const profile of ["debug", "release"]) {
            const build = path.join(root, "cmake-build-" + profile);
            fs.mkdirSync(path.join(build, "bin"), { recursive: true });
            fs.writeFileSync(path.join(build, "CMakeCache.txt"), "CMAKE_GENERATOR:INTERNAL=Ninja\n");
        }
        fs.writeFileSync(elfPath, "image");
        const { promise, resolve } = Promise.withResolvers();
        const calls = [];
        let response = promise;
        let saved = { savedDocuments: 2, skippedUntitled: 1 };
        let skipUntitled;
        const rpc = {
            notify() {},
            async request(method, params) {
                if (method === "ui.saveWorkspaceDocuments") {
                    assert.strictEqual(params.root, root);
                    skipUntitled = params.skipUntitled;
                    return saved;
                }
                if (method === "ui.saveAll") assert.fail("must not save other projects");
                assert.strictEqual(method, "cmake.build");
                calls.push(params);
                return response;
            }
        };
        const options = { workspaceFolders: [root], rpc };
        const host = {};
        const vscode = createVscodeShim({ ...options, isTrusted: true });
        const run = (target = elfPath) => preFlashBuild.runPreFlashBuild({ host, vscode, elfPath: target });
        const untrusted = createVscodeShim(options);
        await assert.rejects(preFlashBuild.runPreFlashBuild({ host, vscode: untrusted, elfPath }), /not trusted/);
        untrusted.__clion.dispose();
        const request = rpc.request;
        rpc.request = async (method) => {
            assert.equal(method, "ui.saveWorkspaceDocuments");
            throw Object.assign(new Error("Unknown method"), { code: -32601 });
        };
        await assert.rejects(run(), { code: -32601 });
        rpc.request = request;
        assert.deepStrictEqual(await preFlashBuild.saveWorkspaceDocuments(vscode, root, { skipUntitled: true }), saved);
        assert.strictEqual(skipUntitled, true);
        saved = false;
        await assert.rejects(run(), /save all files/);
        assert.strictEqual(skipUntitled, false);
        saved = { savedDocuments: 1, skippedUntitled: 0 };
        await assert.rejects(run(""), /Select an ELF/);
        await assert.rejects(run(__filename), /inside the project/);
        assert.strictEqual(calls.length, 0);
        const pending = run();
        await waitFor(() => calls.length === 1);
        assert.deepStrictEqual(calls[0], { buildDir: fs.realpathSync(dir), target: "bin/app.elf" });
        assert.ok(preFlashBuild.isBuildRunning(host));
        await assert.rejects(run(), /already running/);
        resolve({ exitCode: 0, stage: "build", diagnosticTail: "linked app.elf" });
        const built = await pending;
        assert.strictEqual(built.code, 0);
        assert.strictEqual(built.exitCode, 0);
        assert.strictEqual(built.stage, "build");
        assert.strictEqual(built.buildDir, fs.realpathSync(dir));
        assert.strictEqual(built.diagnosticTail, "linked app.elf");
        for (const [result, error] of [
            [{ exitCode: 2, diagnosticTail: "undefined reference" }, /exit code 2/],
            [{ exitCode: null }, /cancelled/],
            [{}, /Missing CMake/]
        ]) {
            response = result;
            await assert.rejects(run(), error);
        }
        response = { exitCode: 0 };
        fs.writeFileSync(path.join(dir, "CMakeCache.txt"), "CMAKE_GENERATOR:INTERNAL=Unix Makefiles");
        await assert.rejects(run(), /Ninja/);
        vscode.__clion.dispose();
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

async function testDefaultExecutableFromPackageJson() {
    const fs = require("fs");
    const os = require("os");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ep-dap-pkg-"));
    try {
        fs.writeFileSync(
            path.join(tmpDir, "package.json"),
            JSON.stringify({
                contributes: {
                    debuggers: [
                        {
                            type: "emberprobe",
                            program: "./mock-dap.js",
                            runtime: "node"
                        }
                    ]
                }
            })
        );
        fs.copyFileSync(MOCK_DAP, path.join(tmpDir, "mock-dap.js"));

        const bridge = new DebugBridge({ extensionRoot: tmpDir, disconnectTimeoutMs: 1500 });
        let receivedExecutable = null;
        bridge.registerDebugAdapterDescriptorFactory("emberprobe", {
            createDebugAdapterDescriptor: (_session, executable) => {
                receivedExecutable = executable;
                return new DebugAdapterExecutable(
                    executable.command,
                    [...(executable.args || []), "--emberprobe-mode=openocd"],
                    executable.options
                );
            }
        });

        const folder = { uri: Uri.file(tmpDir), name: "tmp", index: 0 };
        const started = await bridge.startDebugging(folder, { type: "emberprobe", request: "launch", name: "PkgTest" });
        assert.strictEqual(started, true);
        assert.ok(receivedExecutable instanceof DebugAdapterExecutable);
        assert.strictEqual(receivedExecutable.command, process.execPath);
        assert.deepStrictEqual(receivedExecutable.args, [path.join(tmpDir, "mock-dap.js")]);
        assert.ok(bridge.activeDebugSession);

        const threads = await bridge.activeDebugSession.customRequest("threads", {});
        assert.deepStrictEqual(threads, { threads: [{ id: 1, name: "main" }] });
        await bridge.dispose();

        // When no factory is registered, DebugBridge falls back to the manifest executable.
        const fallbackBridge = new DebugBridge({ extensionRoot: tmpDir, disconnectTimeoutMs: 1500 });
        const fallbackStarted = await fallbackBridge.startDebugging(folder, {
            type: "emberprobe",
            request: "attach",
            name: "FallbackTest"
        });
        assert.strictEqual(fallbackStarted, true);
        const fallbackThreads = await fallbackBridge.activeDebugSession.customRequest("threads", {});
        assert.deepStrictEqual(fallbackThreads, { threads: [{ id: 1, name: "main" }] });
        await fallbackBridge.dispose();
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

async function run() {
    await scenario("Failed adapter spawn does not announce or retain a debug session", async () => {
        const notifications = [];
        const bridge = new DebugBridge({ rpc: { notify: (method) => notifications.push(method) } });
        bridge.registerDebugAdapterDescriptorFactory("emberprobe", {
            createDebugAdapterDescriptor: () => new DebugAdapterExecutable(path.join(__dirname, "missing-adapter"), [])
        });
        let starts = 0;
        bridge.onDidStartDebugSession(() => starts++);
        await assert.rejects(bridge.startDebugging(null, { type: "emberprobe" }), { code: "ENOENT" });
        assert.strictEqual(starts, 0);
        assert.strictEqual(bridge.activeDebugSession, undefined);
        assert.deepStrictEqual(notifications, []);
        await bridge.dispose();
    });
    await scenario("Closed or failed adapter writes reject external and internal requests immediately", async () => {
        const bridge = new DebugBridge();
        for (const stdin of [
            { destroyed: true },
            { writableEnded: true },
            {
                write() {
                    throw new Error("Write failed");
                }
            },
            {
                write(_frame, done) {
                    queueMicrotask(() => done(new Error("Write failed")));
                }
            }
        ]) {
            const state = {
                child: { stdin },
                trackers: [],
                nextAdapterSeq: 1,
                internalSeqBase: 1000,
                pendingInternal: new Map(),
                externalSeqMap: new Map()
            };
            bridge._sessions.set("test", state);
            const ack = await bridge.sendDapMessage("test", { type: "request", seq: 1, command: "next" });
            assert.equal(ack.ok, false);
            assert.match(ack.error, /closed|Write failed/);
            assert.equal(state.externalSeqMap.size, 0);
            await assert.rejects(bridge._sendInternalRequest("test", "threads"), /closed|Write failed/);
            assert.equal(state.pendingInternal.size, 0);
        }
    });
    await testDapBridgeLifecycleAndIsolation();
    await testDefaultExecutableFromPackageJson();
    await scenario("Bind pre-flash builds to the selected output and wait for success", testCmakeBuildProxy);

    await scenario(
        "Breakpoints dispatch DAP requests, populate getDebugProtocolBreakpoint, and attach disconnect preserves target",
        async () => {
            const sent = [];
            const bridge = new DebugBridge({ disconnectTimeoutMs: 1500 });
            bridge.registerDebugAdapterDescriptorFactory("emberprobe", {
                createDebugAdapterDescriptor: () => new DebugAdapterExecutable(process.execPath, [MOCK_DAP])
            });
            bridge.registerDebugAdapterTrackerFactory("emberprobe", {
                createDebugAdapterTracker: () => ({
                    onWillReceiveMessage: (msg) => sent.push(msg)
                })
            });
            const folder = { uri: Uri.file(REPO_ROOT), name: "repo", index: 0 };
            await bridge.startDebugging(folder, { type: "emberprobe", request: "attach", name: "AttachTest" });
            const session = bridge.activeDebugSession;
            assert.ok(session);

            // Programmatic addBreakpoints dispatches real setBreakpoints & setFunctionBreakpoints.
            const srcBp = {
                id: "bp-1",
                enabled: true,
                location: { uri: Uri.file(path.join(REPO_ROOT, "main.c")), range: { start: { line: 9, character: 0 } } }
            };
            const fnBp = { id: "fn-1", enabled: true, functionName: "app_tick" };
            bridge.addBreakpoints([srcBp, fnBp]);
            const resolvedSrc = await session.getDebugProtocolBreakpoint(srcBp);
            const resolvedFn = await session.getDebugProtocolBreakpoint(fnBp);
            assert.strictEqual(resolvedSrc?.verified, true);
            assert.strictEqual(resolvedSrc?.line, 10);
            assert.strictEqual(resolvedFn?.verified, true);
            assert.ok(sent.some((m) => m.command === "setBreakpoints"));
            assert.ok(sent.some((m) => m.command === "setFunctionBreakpoints"));

            // Removing clears cached protocol breakpoint and sends empty setBreakpoints.
            bridge.removeBreakpoints([srcBp]);
            assert.strictEqual(await session.getDebugProtocolBreakpoint(srcBp), undefined);

            // Attach disconnect sends terminateDebuggee: false.
            await bridge.stopDebugging(session);
            const disc = sent.find((m) => m.command === "disconnect");
            assert.strictEqual(disc?.arguments?.terminateDebuggee, false);
            await bridge.dispose();

            // cmake-build buildPlan returns coded errors (never uncoded UNKNOWN_ERROR).
            const { buildPlan } = require("../cmake-build");
            assert.throws(() => buildPlan(REPO_ROOT, ""), { code: "flash.buildDirNotFound" });
            assert.throws(
                () => buildPlan(REPO_ROOT, "/nonexistent/outside.elf"),
                (err) => Boolean(err.code)
            );
        }
    );
}

module.exports = { run };
