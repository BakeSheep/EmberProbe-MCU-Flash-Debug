"use strict";

const assert = require("assert");
const path = require("path");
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
    const sent = bridge.sendDapMessage(startedSession.id, { seq: 1, type: "request", command: "initialize", arguments: {} });
    assert.strictEqual(sent.ok, true);

    const deadline = Date.now() + 3000;
    while (
        Date.now() < deadline &&
        !rpcNotifications.some((n) => n.method === "debug.dapMessage" && n.params.message.command === "initialize")
    ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const initResp = rpcNotifications.find(
        (n) => n.method === "debug.dapMessage" && n.params.message.type === "response" && n.params.message.command === "initialize"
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

    await bridge.stopDebugging(startedSession);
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

    for (const [exitCode, expectError] of [
        [0, null],
        [2, /flash\.buildFailed|exit code 2/i],
        [null, /flash\.buildCancelled|cancelled/i]
    ]) {
        const fakeRpc = {
            notify() {},
            request: async (method) => {
                assert.strictEqual(method, "cmake.build");
                return { exitCode };
            }
        };
        const vscode = createVscodeShim({
            extensionPath: REPO_ROOT,
            workspaceFolders: [REPO_ROOT],
            isTrusted: true,
            rpc: fakeRpc,
            preferClionCmakeBuild: true
        });
        if (!expectError) {
            const res = await preFlashBuild.runPreFlashBuild({ host: {}, vscode, elfPath: "" });
            assert.strictEqual(res.code, 0);
        } else {
            await assert.rejects(() => preFlashBuild.runPreFlashBuild({ host: {}, vscode, elfPath: "" }), expectError);
        }
        vscode.__clion.dispose();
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
    await testDapBridgeLifecycleAndIsolation();
    await testDefaultExecutableFromPackageJson();
    await testCmakeBuildProxy();
}

module.exports = { run };
