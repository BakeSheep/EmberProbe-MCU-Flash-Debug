"use strict";
// MCP registration: feature detection and availability of the VS Code provider and Cursor extension API, the stable
// launcher and POSIX wrapper script, absolute-path launch commands, per-client installation (CLI / install link /
// clipboard), and CLI lookup and invocation.
const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const YAML = require("yaml");
const { execFileSync } = require("child_process");
const {
    CLIENTS,
    McpRegistration,
    configSnippet,
    cursorInstallLink,
    findExecutable,
    findWindowsNodeCandidates,
    installArgs,
    launcherSource,
    parseNodeMajor,
    probeNodeExecutable,
    runCli,
    sanitizedNodeEnv,
    serverCommand,
    wrapperSource
} = require("../src/services/mcpRegistration");
const {
    clientStatus,
    commitClientInstall,
    prepareClientInstall,
    prepareClientUninstall
} = require("../src/services/mcpConfigFiles");

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mcp-registration-")));
const RUNTIME = "C:\\Program Files\\Microsoft VS Code\\Code.exe";
let clientNumber = 0;

class EventEmitter {
    constructor() {
        this.listeners = [];
        this.event = (listener) => this.listeners.push(listener);
    }
    fire() {
        for (const listener of this.listeners) listener();
    }
    dispose() {}
}
class McpStdioServerDefinition {
    constructor(label, command, args, env, version) {
        Object.assign(this, { label, command, args, env, version });
    }
}

function setup(vscodeExtra = {}, state = {}) {
    const posted = [];
    const clientHome = path.join(base, `client-${++clientNumber}`);
    const context = {
        extensionPath: path.join(base, "extension"),
        globalStorageUri: { fsPath: path.join(base, "storage") },
        extension: { packageJSON: { version: "0.9.0" } },
        subscriptions: []
    };
    const messages = [];
    const clipboard = [];
    const opened = [];
    const cli = [];
    const vscode = {
        EventEmitter,
        Uri: { parse: (value) => ({ value }) },
        window: {
            showQuickPick: async (items) => {
                state.picks = items;
                return items.find((item) => item.client === state.pick);
            },
            showWarningMessage: async (...args) => {
                messages.push(["warn", ...args]);
                return args[1]?.modal ? state.confirm : undefined;
            },
            showErrorMessage: (...args) => messages.push(["error", ...args]),
            showInformationMessage: async (...args) => {
                messages.push(["info", ...args]);
                if (args[1]?.modal) await state.onConfirm?.(...args);
                return args[1]?.modal ? state.confirm : undefined;
            }
        },
        env: {
            remoteName: state.remoteName,
            clipboard: { writeText: async (value) => clipboard.push(value) },
            openExternal: async (uri) => {
                opened.push(uri.value);
                return state.openExternal !== false;
            }
        },
        ...vscodeExtra
    };
    const events = { resolved: 0 };
    const registration = new McpRegistration({
        vscode,
        context,
        t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
        isAvailable: () => state.available !== false,
        isEnabled: () => state.enabled === true,
        instanceId: () => "a".repeat(32),
        onResolve: async () => {
            events.resolved++;
        },

        platform: state.platform || "win32",
        runtime: state.runtime || RUNTIME,
        findExecutable: (name) => (state.executables || {})[name] || "",
        findNodeCandidates: () => state.nodeCandidates || [],
        probeNode: state.probeNode,
        runCli: async (file, args) => {
            cli.push([file, ...args]);
            return (state.cliResults || []).shift() || { ok: true, stdout: "", stderr: "" };
        },
        post: (message) => posted.push(message),
        prepareInstall: async (client, snippet) => {
            if (state.prepareError) throw new Error(state.prepareError);
            return prepareClientInstall(client, snippet, { home: clientHome, env: {} });
        },
        prepareUninstall: (client) => prepareClientUninstall(client, { home: clientHome, env: {} }),
        readStatus: (client, snippet) => clientStatus(client, snippet, { home: clientHome, env: {} }),
        commitInstall: async (plan) => {
            if (state.commitError) throw new Error(state.commitError);
            return commitClientInstall(plan);
        }
    });
    return { registration, context, messages, clipboard, opened, cli, events, vscode, state, clientHome, posted };
}

function cursorApi() {
    const calls = [];
    return {
        calls,
        mcp: {
            registerServer: (config) => calls.push(["register", config]),
            unregisterServer: (name) => calls.push(["unregister", name])
        }
    };
}

(async () => {
    try {
        await scenario("Skip quietly when no MCP registration API is available", () => {
            const { registration, context } = setup();
            assert.strictEqual(registration.register(), false);
            assert.strictEqual(context.subscriptions.length, 0);
            assert.strictEqual(setup({ lm: {} }).registration.register(), false);
            assert.strictEqual(setup({ cursor: { mcp: {} } }).registration.register(), false);
        });

        await scenario("Offer a VS Code stdio definition bound to this window's Bridge instance", async () => {
            let provider;
            const state = {};
            const { registration, context, events } = setup(
                {
                    McpStdioServerDefinition,
                    lm: {
                        registerMcpServerDefinitionProvider: (id, value) => {
                            assert.strictEqual(id, "emberprobe");
                            provider = value;
                            return { dispose() {} };
                        }
                    }
                },
                state
            );
            assert.strictEqual(registration.register(), true);
            assert.strictEqual(registration.host, "vscode");
            assert.strictEqual(context.subscriptions.length, 2);
            const [definition] = provider.provideMcpServerDefinitions();
            assert.strictEqual(definition.command, process.execPath);
            assert.deepStrictEqual(definition.args, [path.join(context.extensionPath, "dist", "mcp-server.js")]);
            assert.deepStrictEqual(definition.env, {
                ELECTRON_RUN_AS_NODE: "1",
                EMBERPROBE_BRIDGE_INSTANCE: "a".repeat(32),
                EMBERPROBE_BRIDGE_REGISTRY: path.join(context.globalStorageUri.fsPath, "agent-bridges")
            });
            assert.strictEqual(definition.version, "0.9.0");
            assert.strictEqual(await provider.resolveMcpServerDefinition(definition), definition);
            assert.strictEqual(events.resolved, 1, "resolving starts the Bridge for this window");
            let changes = 0;
            provider.onDidChangeMcpServerDefinitions(() => changes++);
            registration.changed();
            assert.strictEqual(changes, 1);
            state.available = false;
            assert.deepStrictEqual(provider.provideMcpServerDefinitions(), []);
            assert.strictEqual(await provider.resolveMcpServerDefinition(definition), undefined);
            assert.strictEqual(events.resolved, 1, "a disabled workspace never starts the Bridge");
        });

        await scenario("Register with Cursor only while Agent access is enabled", () => {
            const cursor = cursorApi();
            const state = { enabled: false };
            const lmCalls = [];
            const { registration, context, events } = setup(
                {
                    cursor,
                    McpStdioServerDefinition,
                    lm: { registerMcpServerDefinitionProvider: () => lmCalls.push(1) }
                },
                state
            );
            assert.strictEqual(registration.register(), true);
            assert.strictEqual(registration.host, "cursor");
            assert.strictEqual(lmCalls.length, 0, "Cursor's own API wins over the VS Code provider");
            assert.deepStrictEqual(cursor.calls, [], "nothing is registered before Agent access is enabled");
            state.enabled = true;
            registration.changed();
            assert.deepStrictEqual(cursor.calls, [
                [
                    "register",
                    {
                        name: "emberprobe",
                        server: {
                            command: RUNTIME,
                            args: [path.join(context.extensionPath, "dist", "mcp-server.js")],
                            env: { ELECTRON_RUN_AS_NODE: "1" }
                        }
                    }
                ]
            ]);
            registration.syncCursor();
            assert.strictEqual(cursor.calls.length, 1, "an unchanged registration is not repeated");
            registration.changed();
            assert.strictEqual(cursor.calls.length, 1, "configuration notifications keep the same complete catalog");
            assert.ok(!("EMBERPROBE_BRIDGE_INSTANCE" in cursor.calls[0][1].server.env), "not bound to one window");
            state.enabled = false;
            registration.changed();
            assert.deepStrictEqual(cursor.calls.at(-1), ["unregister", "emberprobe"]);
            assert.strictEqual(events.resolved, 0, "registering never starts the Bridge");
        });

        await scenario("Keep a failing Cursor registration retryable", () => {
            const cursor = cursorApi();
            let fail = true;
            cursor.mcp.registerServer = (config) => {
                if (fail) throw new Error("not ready");
                cursor.calls.push(["register", config]);
            };
            const { registration } = setup({ cursor }, { enabled: true });
            const warn = console.warn;
            console.warn = () => {};
            try {
                registration.register();
            } finally {
                console.warn = warn;
            }
            assert.strictEqual(registration.cursorServer, "");
            fail = false;
            registration.syncCursor();
            assert.strictEqual(cursor.calls.length, 1);
        });

        await scenario("Skip Cursor registration in remote windows", () => {
            const cursor = cursorApi();
            const { registration } = setup({ cursor }, { enabled: true, remoteName: "ssh-remote" });
            assert.strictEqual(registration.register(), false);
            assert.deepStrictEqual(cursor.calls, []);
        });

        await scenario("Write a stable launcher that loads the installed server", async () => {
            const { registration, context } = setup();
            const file = await registration.writeLauncher();
            assert.strictEqual(file, path.join(context.globalStorageUri.fsPath, "mcp", "emberprobe-mcp.js"));
            assert.strictEqual(fs.readFileSync(file, "utf8"), launcherSource(registration.serverPath()));
            assert.ok(!fs.existsSync(registration.wrapperPath()), "Windows needs no shell wrapper");
            // The launcher calls main() exported by the bundled entry point; checked with a fake server
            const fake = path.join(base, "fake-server.js");
            fs.writeFileSync(fake, "exports.main = async () => { process.stdout.write('started'); };");
            const launcher = path.join(base, "launcher.js");
            fs.writeFileSync(launcher, launcherSource(fake));
            assert.strictEqual(execFileSync(process.execPath, [launcher], { encoding: "utf8" }), "started");
        });

        await scenario("Write an executable POSIX wrapper around the editor runtime", async () => {
            const { registration } = setup({}, { platform: "linux", runtime: process.execPath });
            const launcher = await registration.writeLauncher();
            const wrapper = registration.wrapperPath();
            assert.strictEqual(fs.readFileSync(wrapper, "utf8"), wrapperSource(process.execPath, launcher));
            const fake = path.join(base, "it's server.js");
            fs.writeFileSync(
                fake,
                "exports.main = async () => { process.stdout.write(String(process.env.ELECTRON_RUN_AS_NODE)); };"
            );
            const launch = path.join(base, "launch.js");
            fs.writeFileSync(launch, launcherSource(fake));
            const env = { ...process.env };
            delete env.ELECTRON_RUN_AS_NODE;
            assert.strictEqual(execFileSync(process.execPath, [launch], { encoding: "utf8", env }), "undefined");
            if (process.platform === "win32") return;
            assert.ok(fs.statSync(wrapper).mode & 0o100, "wrapper is executable");
            const script = path.join(base, "wrapper-check");
            fs.writeFileSync(script, wrapperSource(process.execPath, launch), { mode: 0o755 });
            assert.strictEqual(execFileSync(script, { encoding: "utf8", env }), "1");
            // Falls back to node on PATH when the runtime no longer exists
            fs.writeFileSync(script, wrapperSource(path.join(base, "gone"), launch));
            env.PATH = `${path.dirname(process.execPath)}:${process.env.PATH}`;
            assert.strictEqual(execFileSync(script, { encoding: "utf8", env }), "undefined");
        });

        await scenario("Use absolute runtime paths and prefer native node.exe on Windows when available", () => {
            const common = { runtime: RUNTIME, launcher: "C:\\s\\mcp.js", wrapper: "/s/mcp" };
            assert.deepStrictEqual(serverCommand({ platform: "win32", ...common }), {
                command: RUNTIME,
                args: ["C:\\s\\mcp.js"],
                env: { ELECTRON_RUN_AS_NODE: "1" }
            });
            assert.deepStrictEqual(
                serverCommand({ platform: "win32", ...common, nodeRuntime: "D:\\nodejs\\node.exe" }),
                {
                    command: "D:\\nodejs\\node.exe",
                    args: ["C:\\s\\mcp.js"],
                    env: {}
                }
            );
            assert.deepStrictEqual(
                serverCommand({ platform: "darwin", ...common, nodeRuntime: "/usr/local/bin/node" }),
                {
                    command: "/s/mcp",
                    args: [],
                    env: {}
                }
            );
        });

        await scenario(
            "Codex only registers Windows Node paths that resolve independently of the current drive",
            async () => {
                const relative = ["\\Program Files\\nodejs", "/nodejs", "D:nodejs"];
                const unc = "\\\\server\\share\\nodejs";
                const fnm = "C:\\Users\\me\\AppData\\Local\\fnm_multishells\\123_0";
                const candidates = findWindowsNodeCandidates(
                    { Path: [...relative, fnm, unc].join(";") },
                    {
                        statSync: () => ({ isFile: () => true, mtimeMs: 1, size: 10 }),
                        realpathSync: () => "\\nodejs\\node.exe"
                    }
                );
                const uncNode = path.win32.join(unc, "node.exe");
                assert.deepStrictEqual(
                    candidates.map(({ file }) => file),
                    [uncNode]
                );
                const files = relative.map((dir) => dir + "\\node.exe");
                for (const file of files) {
                    assert.deepStrictEqual(await probeNodeExecutable(file, { execFile: assert.fail }), { ok: false });
                    assert.strictEqual(
                        serverCommand({ platform: "win32", runtime: RUNTIME, nodeRuntime: file }).command,
                        RUNTIME
                    );
                }
                const probes = [];
                const { registration, clientHome } = setup(
                    {},
                    {
                        platform: "win32",
                        nodeCandidates: files,
                        probeNode: async (file) => {
                            probes.push(file);
                            return true;
                        }
                    }
                );
                assert.strictEqual((await registration.serverSpec("codex")).command, RUNTIME);
                files.push(uncNode);
                const spec = await registration.serverSpec("codex");
                assert.strictEqual(spec.command, uncNode);
                assert.deepStrictEqual(probes, [uncNode]);
                const old = configSnippet("codex", { ...spec, command: files[0] });
                await commitClientInstall(await prepareClientInstall("codex", old, { home: clientHome, env: {} }));
                assert.strictEqual((await registration.readClient("codex", spec)).state, "outdated");
                await registration.runClientAction("codex", "upgrade");
                assert.strictEqual((await registration.readClient("codex", spec)).state, "installed");
            }
        );

        await scenario("Discover, validate, scope and cache Windows node.exe candidates for Codex", async () => {
            assert.strictEqual(parseNodeMajor("v24.16.0\n"), 24);
            assert.strictEqual(parseNodeMajor("18.20.4"), 18);
            assert.strictEqual(parseNodeMajor("invalid"), 0);

            const cleanEnv = sanitizedNodeEnv({
                PATH: "D:\\nodejs",
                SYSTEMROOT: "C:\\Windows",
                ELECTRON_RUN_AS_NODE: "1",
                electron_no_attach_console: "1",
                NODE_OPTIONS: "--require=evil.js"
            });
            assert.deepStrictEqual(cleanEnv, { PATH: "D:\\nodejs", SYSTEMROOT: "C:\\Windows" });

            let seenEnv;
            const fakeExec =
                (stdout, err = null) =>
                (_file, _args, options, cb) => {
                    seenEnv = options.env;
                    cb(err, stdout, "");
                };
            assert.deepStrictEqual(
                await probeNodeExecutable("D:\\nodejs\\node.exe", {
                    execFile: fakeExec("v22.11.0\r\n"),
                    env: { PATH: "D:\\nodejs", ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--inspect" }
                }),
                { ok: true }
            );
            assert.deepStrictEqual(seenEnv, { PATH: "D:\\nodejs" });
            assert.deepStrictEqual(
                await probeNodeExecutable("D:\\nodejs\\node.exe", { execFile: fakeExec("v16.20.2\r\n") }),
                { ok: false },
                "Node older than v18 is rejected"
            );
            assert.deepStrictEqual(
                await probeNodeExecutable("C:\\shims\\node.cmd", { execFile: fakeExec("v24.0.0\r\n") }),
                { ok: false },
                ".cmd shims are never passed as MCP stdio commands"
            );
            assert.deepStrictEqual(
                await probeNodeExecutable("relative\\node.exe", { execFile: fakeExec("v24.0.0\r\n") }),
                { ok: false },
                "relative node.exe paths are rejected"
            );
            assert.deepStrictEqual(
                await probeNodeExecutable("D:\\nodejs\\node.exe", {
                    execFile: fakeExec("", Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
                }),
                { ok: false }
            );
            assert.deepStrictEqual(
                await probeNodeExecutable("D:\\nodejs\\node.exe", {
                    execFile: fakeExec("", Object.assign(new Error("timed out"), { killed: true }))
                }),
                { ok: false, transient: true }
            );

            const existingFiles = new Map([
                ["c:\\shims\\node.cmd", { mtimeMs: 1, size: 10 }],
                ["d:\\rel\\node.exe", { mtimeMs: 2, size: 20 }],
                ["d:\\old-node\\node.exe", { mtimeMs: 3, size: 30 }],
                ["d:\\nodejs\\node.exe", { mtimeMs: 4, size: 40 }],
                ["c:\\users\\me\\appdata\\local\\fnm_multishells\\111_0\\node.exe", { mtimeMs: 5, size: 50 }],
                ["c:\\users\\me\\appdata\\local\\fnm_multishells\\222_0\\node.exe", { mtimeMs: 6, size: 60 }],
                [
                    "c:\\users\\me\\appdata\\roaming\\fnm\\node-versions\\v22.0.0\\installation\\node.exe",
                    { mtimeMs: 7, size: 70 }
                ]
            ]);
            const candidates = findWindowsNodeCandidates(
                {
                    Path: [
                        ' "C:\\shims" ',
                        ".\\rel",
                        ' "D:\\old-node" ',
                        "D:\\nodejs",
                        "d:\\nodejs\\",
                        "C:\\Users\\me\\AppData\\Local\\fnm_multishells\\111_0",
                        "C:\\Users\\me\\AppData\\Local\\fnm_multishells\\222_0"
                    ].join(";")
                },
                {
                    statSync: (file) => {
                        const meta = existingFiles.get(file.toLowerCase());
                        if (!meta) throw new Error("ENOENT");
                        return { isFile: () => true, ...meta };
                    },
                    realpathSync: (file) => {
                        if (file.includes("111_0")) throw new Error("gone");
                        return "C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v22.0.0\\installation\\node.exe";
                    }
                }
            );
            assert.deepStrictEqual(
                candidates.map((item) => item.file),
                [
                    "D:\\old-node\\node.exe",
                    "D:\\nodejs\\node.exe",
                    "C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v22.0.0\\installation\\node.exe"
                ]
            );

            let probes = [];
            let currentCandidates = [
                { file: "C:\\shims\\node.cmd", fingerprint: "cmd|1" },
                { file: "relative\\node.exe", fingerprint: "rel|1" },
                { file: "D:\\old-node\\node.exe", fingerprint: "old|1" },
                { file: "D:\\nodejs\\node.exe", fingerprint: "good|1" }
            ];
            const withNode = setup(
                {},
                {
                    platform: "win32",
                    nodeCandidates: currentCandidates,
                    probeNode: async (file) => {
                        probes.push(file);
                        await Promise.resolve();
                        return file === "D:\\nodejs\\node.exe";
                    }
                }
            );
            const [codexFirst, codexConcurrent] = await Promise.all([
                withNode.registration.serverSpec("codex"),
                withNode.registration.serverSpec("codex")
            ]);
            assert.deepStrictEqual(codexFirst, {
                command: "D:\\nodejs\\node.exe",
                args: [withNode.registration.launcherPath()],
                env: {}
            });
            assert.deepStrictEqual(codexConcurrent, codexFirst);
            assert.deepStrictEqual(probes, ["D:\\old-node\\node.exe", "D:\\nodejs\\node.exe"]);
            assert.deepStrictEqual(await withNode.registration.serverSpec("codex"), codexFirst);
            assert.strictEqual(probes.length, 2, "cached non-transient results avoid re-probing");

            for (const other of ["claude", "gemini", "opencode", "antigravity", "dsh", "workbuddy", ""]) {
                assert.deepStrictEqual(
                    await withNode.registration.serverSpec(other),
                    {
                        command: RUNTIME,
                        args: [withNode.registration.launcherPath()],
                        env: { ELECTRON_RUN_AS_NODE: "1" }
                    },
                    `non-Codex client ${other || "<default>"} keeps bundled Electron`
                );
            }

            // Fingerprint change (e.g. symlink switch or in-place upgrade) invalidates the cache.
            currentCandidates[3] = { file: "D:\\nodejs\\node.exe", fingerprint: "good|2" };
            await withNode.registration.serverSpec("codex");
            assert.deepStrictEqual(probes, ["D:\\old-node\\node.exe", "D:\\nodejs\\node.exe", "D:\\nodejs\\node.exe"]);

            // Transient timeouts are never cached as permanent failures.
            let attempts = 0;
            const timeoutThenOk = setup(
                {},
                {
                    platform: "win32",
                    nodeCandidates: [{ file: "D:\\nodejs\\node.exe", fingerprint: "node|1" }],
                    probeNode: async () => {
                        attempts++;
                        return attempts === 1 ? { ok: false, transient: true } : { ok: true };
                    }
                }
            );
            assert.deepStrictEqual(await timeoutThenOk.registration.serverSpec("codex"), {
                command: RUNTIME,
                args: [timeoutThenOk.registration.launcherPath()],
                env: { ELECTRON_RUN_AS_NODE: "1" }
            });
            assert.deepStrictEqual(await timeoutThenOk.registration.serverSpec("codex"), {
                command: "D:\\nodejs\\node.exe",
                args: [timeoutThenOk.registration.launcherPath()],
                env: {}
            });
            assert.strictEqual(attempts, 2);

            // End-to-end sidebar status & upgrade: only Codex upgrades to node.exe while Claude stays installed.
            const upgradeSetup = setup(
                {},
                {
                    platform: "win32",
                    nodeCandidates: [{ file: "D:\\nodejs\\node.exe", fingerprint: "node|1" }],
                    probeNode: async () => ({ ok: true })
                }
            );
            const electronSpec = {
                command: RUNTIME,
                args: [upgradeSetup.registration.launcherPath()],
                env: { ELECTRON_RUN_AS_NODE: "1" }
            };
            await commitClientInstall(
                await prepareClientInstall("codex", configSnippet("codex", electronSpec), {
                    home: upgradeSetup.clientHome,
                    env: {}
                })
            );
            await commitClientInstall(
                await prepareClientInstall("claude", configSnippet("claude", electronSpec), {
                    home: upgradeSetup.clientHome,
                    env: {}
                })
            );
            const beforeUpgrade = await upgradeSetup.registration.clientStatuses();
            assert.strictEqual(beforeUpgrade.clients.find((c) => c.client === "codex").state, "outdated");
            assert.strictEqual(beforeUpgrade.clients.find((c) => c.client === "claude").state, "installed");
            await upgradeSetup.registration.runClientAction("codex", "upgrade");
            const afterUpgrade = await upgradeSetup.registration.clientStatuses();
            assert.strictEqual(afterUpgrade.clients.find((c) => c.client === "codex").state, "installed");
            const codexToml = fs.readFileSync(path.join(upgradeSetup.clientHome, ".codex", "config.toml"), "utf8");
            assert.ok(codexToml.includes("D:\\\\nodejs\\\\node.exe"));
            assert.ok(!codexToml.includes("ELECTRON_RUN_AS_NODE"));
            assert.ok(!codexToml.includes("[mcp_servers.emberprobe.env]"));
        });

        await scenario("Generate per-client install commands, links and configuration", () => {
            const spec = { command: RUNTIME, args: ["C:\\Users\\me\\mcp.js"], env: { ELECTRON_RUN_AS_NODE: "1" } };
            assert.deepStrictEqual(installArgs("claude", spec), [
                "mcp",
                "add",
                "--scope",
                "user",
                "emberprobe",
                "-e",
                "ELECTRON_RUN_AS_NODE=1",
                "--",
                RUNTIME,
                "C:\\Users\\me\\mcp.js"
            ]);
            assert.deepStrictEqual(installArgs("codex", spec), [
                "mcp",
                "add",
                "emberprobe",
                "--env",
                "ELECTRON_RUN_AS_NODE=1",
                "--",
                RUNTIME,
                "C:\\Users\\me\\mcp.js"
            ]);
            assert.deepStrictEqual(JSON.parse(configSnippet("json", spec)), {
                mcpServers: { emberprobe: { command: RUNTIME, args: ["C:\\Users\\me\\mcp.js"], env: spec.env } }
            });
            assert.deepStrictEqual(JSON.parse(configSnippet("json", { command: "/s/mcp", args: [], env: {} })), {
                mcpServers: { emberprobe: { command: "/s/mcp", args: [] } }
            });
            const link = new URL(cursorInstallLink(spec));
            assert.strictEqual(link.protocol, "cursor:");
            assert.strictEqual(link.host, "anysphere.cursor-deeplink");
            assert.strictEqual(link.pathname, "/mcp/install");
            assert.strictEqual(link.searchParams.get("name"), "emberprobe");
            assert.deepStrictEqual(JSON.parse(Buffer.from(link.searchParams.get("config"), "base64").toString()), {
                command: RUNTIME,
                args: ["C:\\Users\\me\\mcp.js"],
                env: { ELECTRON_RUN_AS_NODE: "1" }
            });
            assert.strictEqual(configSnippet("cursor", spec), cursorInstallLink(spec));
        });

        await scenario("Export Antigravity JSON and a DSH patch with long-call limits and no binding", () => {
            const spec = {
                command: RUNTIME,
                args: ["C:\\Users\\me\\mcp.js"],
                env: { ELECTRON_RUN_AS_NODE: "1", EMBERPROBE_MCP_TOOLSETS: "core,cubemx" }
            };
            const { env } = spec;
            const antigravity = JSON.parse(configSnippet("antigravity", spec));
            assert.deepStrictEqual(antigravity, {
                mcpServers: {
                    emberprobe: { command: RUNTIME, args: spec.args, env, timeoutSeconds: 1800 }
                }
            });
            const patch = YAML.parse(configSnippet("dsh", spec));
            assert.deepStrictEqual(patch, [
                {
                    insert: [
                        {
                            id: "mcp-emberprobe",
                            name: "@deepseek-ai/dsh-mcp-client",
                            config: {
                                serverName: "emberprobe",
                                transport: "stdio",
                                command: RUNTIME,
                                args: spec.args,
                                env,
                                toolCallTimeoutMs: 1800000
                            }
                        }
                    ]
                }
            ]);
            assert.ok(!Object.hasOwn(env, "EMBERPROBE_BRIDGE_INSTANCE"), "exports survive Bridge restarts");
        });

        await scenario("Preserve POSIX paths and YAML-sensitive characters", () => {
            const spec = {
                command: "/home/o'neil/Ember Probe/mcp",
                args: [],
                env: { VALUE: 'true: # \\"quoted\\"\n!!js x\u0085y\u2028z\u2029end' }
            };
            const antigravity = JSON.parse(configSnippet("antigravity", spec));
            const dsh = YAML.parse(configSnippet("dsh", spec))[0].insert[0].config;
            assert.deepStrictEqual(antigravity.mcpServers.emberprobe.env, spec.env);
            assert.deepStrictEqual(dsh.env, spec.env);
            assert.strictEqual(dsh.command, spec.command);
            assert.deepStrictEqual(dsh.args, []);
            const empty = YAML.parse(configSnippet("dsh", { command: "/s/mcp", args: [], env: {} }));
            assert.ok(!Object.hasOwn(empty[0].insert[0].config, "env"));
        });

        await scenario("Find client CLIs on PATH", () => {
            const first = path.join(base, "bin one");
            const second = path.join(base, "bin-two");
            fs.mkdirSync(first, { recursive: true });
            fs.mkdirSync(second, { recursive: true });
            fs.writeFileSync(path.join(first, "claude.ps1"), "");
            fs.writeFileSync(path.join(second, "claude.cmd"), "");
            fs.writeFileSync(path.join(second, "codex"), "", { mode: 0o755 });
            fs.mkdirSync(path.join(first, "codex.exe"));
            if (process.platform === "win32") {
                const winEnv = { Path: `"${first}";${second}` };
                assert.strictEqual(findExecutable("claude", winEnv, "win32"), path.join(second, "claude.cmd"));
                assert.strictEqual(
                    findExecutable("codex", winEnv, "win32"),
                    "",
                    "directories and bare scripts are skipped"
                );
                assert.strictEqual(findExecutable("gemini", winEnv, "win32"), "");
            }
            assert.strictEqual(findExecutable("codex", {}, "linux"), "");
            if (process.platform !== "win32") {
                assert.strictEqual(
                    findExecutable("codex", { PATH: `${first}:${second}` }, "linux"),
                    path.join(second, "codex")
                );
                fs.chmodSync(path.join(second, "codex"), 0o644);
                assert.strictEqual(findExecutable("codex", { PATH: second }, "linux"), "", "must be executable");
            }
        });

        await scenario("Run CLIs without a shell, and .cmd shims through quoted cmd.exe", async () => {
            const calls = [];
            const fake = (file, args, options, callback) => {
                calls.push({ file, args, options });
                callback(calls.length === 2 ? Object.assign(new Error("boom"), { code: 1 }) : null, "out", "err");
            };
            const direct = await runCli("/usr/bin/claude", ["mcp", "add"], { platform: "linux", execFile: fake });
            assert.deepStrictEqual(direct, { ok: true, stdout: "out", stderr: "err" });
            assert.strictEqual(calls[0].file, "/usr/bin/claude");
            assert.strictEqual(calls[0].options.windowsHide, true);
            const shim = await runCli("C:\\npm\\codex.cmd", ["mcp", "add", "C:\\a b\\x.js"], {
                platform: "win32",
                execFile: fake,
                env: { ComSpec: "C:\\Windows\\cmd.exe" }
            });
            assert.deepStrictEqual(shim, { ok: false, stdout: "out", stderr: "err", error: "1" });
            assert.strictEqual(calls[1].file, "C:\\Windows\\cmd.exe");
            assert.deepStrictEqual(calls[1].args, [
                "/d",
                "/s",
                "/c",
                '""C:\\npm\\codex.cmd" "mcp" "add" "C:\\a b\\x.js""'
            ]);
            assert.strictEqual(calls[1].options.windowsVerbatimArguments, true);
            const unsafe = await runCli("C:\\npm\\codex.cmd", ["100%"], { platform: "win32", execFile: fake });
            assert.strictEqual(unsafe.error, "UNSAFE_ARGUMENT");
            assert.strictEqual(calls.length, 2, "unsafe arguments never reach cmd.exe");
            const exe = await runCli("C:\\bin\\claude.exe", ["x"], { platform: "win32", execFile: fake });
            assert.strictEqual(exe.ok, true);
            assert.strictEqual(calls[2].file, "C:\\bin\\claude.exe");
            if (process.platform !== "win32") return;
            // A real .cmd wrapper: arguments arrive unchanged with spaces, parentheses and & in the path
            const dir = path.join(base, "npm (x86) & co");
            fs.mkdirSync(dir, { recursive: true });
            const echo = path.join(dir, "echo-args.js");
            fs.writeFileSync(echo, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
            const cmd = path.join(dir, "tool.cmd");
            fs.writeFileSync(cmd, `@"${process.execPath}" "%~dp0echo-args.js" %*\r\n`);
            const args = [
                "mcp",
                "add",
                "-e",
                "EMBERPROBE_MCP_TOOLSETS=core,debug",
                "--",
                "C:\\Program Files (x86)\\A & B\\Code.exe"
            ];
            const real = await runCli(cmd, args);
            assert.strictEqual(real.ok, true, real.stderr);
            assert.deepStrictEqual(JSON.parse(real.stdout), args);
        });

        await scenario("Install into Claude Code through its CLI after confirmation", async () => {
            const state = { pick: "claude", confirm: "mcp.useCli", executables: { claude: "C:\\npm\\claude.cmd" } };
            const { registration, cli, messages, clipboard, context } = setup({}, state);
            const result = await registration.installClient();
            assert.deepStrictEqual(
                state.picks.map((pick) => pick.client),
                [
                    "claude",
                    "codex",
                    "gemini",
                    "grokbuild",
                    "opencode",
                    "cursor",
                    "antigravity",
                    "copilotCli",
                    "dsh",
                    "kimi",
                    "mcode",
                    "workbuddy",
                    "codebuddy",
                    "hermes",
                    "pi",
                    "omp",
                    "zcode",
                    "qoder",
                    "json"
                ]
            );
            assert.strictEqual(state.picks[0].description, "mcp.method.native");
            assert.strictEqual(state.picks[1].description, "mcp.method.native");
            const launcher = path.join(context.globalStorageUri.fsPath, "mcp", "emberprobe-mcp.js");
            assert.ok(fs.existsSync(launcher), "the launcher is written before installing");
            const confirm = messages.find((message) => message[2]?.modal);
            assert.ok(
                confirm[2].detail.endsWith(
                    `CLI: claude mcp add --scope user emberprobe -e ELECTRON_RUN_AS_NODE=1 -- "${RUNTIME}" ${launcher}`
                ),
                "the exact CLI command is shown before it runs"
            );
            assert.deepStrictEqual(cli, [
                [
                    "C:\\npm\\claude.cmd",
                    ...installArgs("claude", { command: RUNTIME, args: [launcher], env: { ELECTRON_RUN_AS_NODE: "1" } })
                ]
            ]);
            assert.strictEqual(result.ok, true);
            assert.ok(messages.at(-1)[1].startsWith("mcp.installed"));
            assert.strictEqual(clipboard.length, 0);
        });

        await scenario("Preserve an existing entry when adding a server fails", async () => {
            const state = {
                pick: "codex",
                confirm: "mcp.useCli",
                executables: { codex: "/usr/bin/codex" },
                cliResults: [{ ok: false, stdout: "", stderr: "already exists", error: "1" }]
            };
            const { registration, cli, clipboard } = setup({}, state);
            const result = await registration.installClient();
            assert.deepStrictEqual(
                cli.map((call) => call.slice(1, 3)),
                [["mcp", "add"]]
            );
            assert.strictEqual(result.ok, false);
            assert.deepStrictEqual(clipboard, [result.snippet]);
            assert.ok(result.snippet.startsWith("[mcp_servers.emberprobe]"));
        });

        await scenario("Offer native configuration even when a CLI is installed", async () => {
            for (const client of ["claude", "codex", "gemini"]) {
                const { registration, cli, clipboard, messages } = setup(
                    {},
                    {
                        pick: client,
                        confirm: "mcp.copyConfig",
                        executables: { [client]: `/usr/bin/${client}` }
                    }
                );
                const result = await registration.installClient();
                assert.strictEqual(result.method, "clipboard");
                assert.deepStrictEqual(cli, []);
                assert.deepStrictEqual(clipboard, [result.snippet]);
                assert.ok(!result.snippet.includes("EMBERPROBE_WORKSPACE"));
                assert.strictEqual(messages.at(-1)[1], `mcp.configCopied.${client}`);
            }
        });

        await scenario("Install every named harness directly after displaying target files", async () => {
            for (const client of ["claude", "codex", "gemini", "opencode", "antigravity", "dsh", "workbuddy"]) {
                const state = { pick: client, confirm: "mcp.install" };
                const { registration, clientHome, cli, clipboard } = setup({}, state);
                state.onConfirm = (message, options) => {
                    assert.ok(message.startsWith("mcp.nativeConfirm"));
                    assert.ok(options.detail.includes(clientHome), "the exact destination is shown before writing");
                    assert.ok(!fs.existsSync(clientHome), "previewing has no client-file side effects");
                };
                const result = await registration.installClient();
                assert.strictEqual(result.method, "file");
                assert.strictEqual(result.ok, true);
                assert.strictEqual(result.files.length, client === "dsh" ? 2 : 1);
                assert.ok(result.files.every((file) => fs.existsSync(file)));
                assert.deepStrictEqual(cli, []);
                assert.deepStrictEqual(clipboard, []);
            }
        });

        await scenario("Native planning/write failures export a fallback without claiming installation", async () => {
            for (const error of ["prepareError", "commitError"]) {
                const { registration, clientHome, clipboard, messages } = setup(
                    {},
                    { pick: "dsh", confirm: "mcp.install", [error]: "configuration unavailable" }
                );
                const result = await registration.installClient();
                assert.strictEqual(result.method, "file");
                assert.strictEqual(result.ok, false);
                assert.deepStrictEqual(clipboard, [result.snippet]);
                assert.ok(!fs.existsSync(clientHome));
                assert.ok(messages.at(-1)[1].includes("configuration unavailable"));
            }
        });

        await scenario(
            "Native confirmation cancellation and concurrent file edits preserve user settings",
            async () => {
                const cancelled = setup({}, { pick: "dsh" });
                assert.strictEqual(await cancelled.registration.installClient(), null);
                assert.ok(!fs.existsSync(cancelled.clientHome));
                const state = { pick: "claude", confirm: "mcp.install" };
                const concurrent = setup({}, state);
                fs.mkdirSync(concurrent.clientHome);
                const file = path.join(concurrent.clientHome, ".claude.json");
                fs.writeFileSync(file, "{}");
                state.onConfirm = () => fs.writeFileSync(file, '{"newer":"keep"}');
                assert.strictEqual((await concurrent.registration.installClient()).ok, false);
                assert.strictEqual(fs.readFileSync(file, "utf8"), '{"newer":"keep"}');
            }
        );

        await scenario(
            "Install Gemini in user scope with long-call timeout and explicit argument boundaries",
            async () => {
                const { registration, cli, clipboard } = setup(
                    {},
                    { pick: "gemini", confirm: "mcp.useCli", executables: { gemini: "/usr/bin/gemini" } }
                );
                const result = await registration.installClient();
                assert.strictEqual(result.ok, true);
                assert.deepStrictEqual(cli, [
                    ["/usr/bin/gemini", ...installArgs("gemini", await registration.serverSpec("gemini"))]
                ]);
                assert.deepStrictEqual(clipboard, []);
            }
        );

        await scenario(
            "Do not remove server entries after permission, timeout, parse or invocation failures",
            async () => {
                for (const error of ["EACCES", "ETIMEDOUT", "ENOENT", "UNSAFE_ARGUMENT", "1"]) {
                    const { registration, cli, clipboard, messages } = setup(
                        {},
                        {
                            pick: "claude",
                            confirm: "mcp.useCli",
                            executables: { claude: "/usr/bin/claude" },
                            cliResults: [{ ok: false, stdout: "", stderr: "x".repeat(400), error }]
                        }
                    );
                    const result = await registration.installClient();
                    assert.strictEqual(result.ok, false);
                    assert.strictEqual(cli.length, 1);
                    assert.ok(JSON.parse(clipboard[0]).mcpServers.emberprobe.command);
                    assert.ok(
                        messages.at(-1)[1].includes("…" + "x".repeat(300)),
                        "bound error output in notifications"
                    );
                }
            }
        );

        await scenario(
            "Copy native configuration on CLI failure or absence; cancellation has no side effects",
            async () => {
                const failing = setup(
                    {},
                    {
                        pick: "codex",
                        confirm: "mcp.useCli",
                        executables: { codex: "/usr/bin/codex" },
                        cliResults: [{ ok: false, stdout: "", stderr: "config.toml is read-only", error: "1" }]
                    }
                );
                const failed = await failing.registration.installClient();
                assert.strictEqual(failed.ok, false);
                assert.deepStrictEqual(failing.clipboard, [failed.snippet]);
                assert.ok(failing.messages.at(-1)[1].includes("config.toml is read-only"));

                const unsafe = setup(
                    {},
                    {
                        pick: "claude",
                        confirm: "mcp.useCli",
                        executables: { claude: "C:\\npm\\claude.cmd" },
                        cliResults: [{ ok: false, stdout: "", stderr: "", error: "UNSAFE_ARGUMENT" }]
                    }
                );
                assert.strictEqual((await unsafe.registration.installClient()).ok, false);
                assert.strictEqual(unsafe.cli.length, 1, "an unsafe command is not retried with remove");

                const missing = setup({}, { pick: "claude", confirm: "mcp.copyConfig" });
                const copied = await missing.registration.installClient();
                assert.strictEqual(copied.method, "clipboard");
                assert.deepStrictEqual(missing.clipboard, [copied.snippet]);
                assert.ok(JSON.parse(copied.snippet).mcpServers.emberprobe.command);
                assert.strictEqual(missing.messages.at(-1)[0], "info");
                assert.deepStrictEqual(missing.cli, []);

                const cancelled = setup({}, { pick: "claude", executables: { claude: "/usr/bin/claude" } });
                assert.strictEqual(await cancelled.registration.installClient(), null);
                assert.deepStrictEqual(cancelled.cli, []);

                const dismissed = setup({}, {});
                assert.strictEqual(
                    await dismissed.registration.installClient(),
                    null,
                    "dismissing the picker does nothing"
                );
                assert.deepStrictEqual(dismissed.clipboard, []);
            }
        );

        await scenario("Open the Cursor install link and copy other clients' JSON", async () => {
            const cursor = setup({}, { pick: "cursor" });
            const result = await cursor.registration.installClient();
            assert.strictEqual(result.method, "link");
            assert.deepStrictEqual(cursor.opened, [result.snippet]);
            assert.ok(
                result.snippet.startsWith("cursor://anysphere.cursor-deeplink/mcp/install?name=emberprobe&config=")
            );

            const blocked = setup({}, { pick: "cursor", openExternal: false });
            const fallback = await blocked.registration.installClient();
            assert.strictEqual(fallback.method, "clipboard");
            assert.deepStrictEqual(blocked.clipboard, [fallback.snippet]);

            const json = setup({}, { pick: "json" });
            const copied = await json.registration.installClient();
            assert.strictEqual(copied.method, "clipboard");
            assert.ok(JSON.parse(json.clipboard[0]).mcpServers.emberprobe.command);
            assert.strictEqual(json.messages.at(-1)[0], "info");
        });

        await scenario(
            "Copy named client configurations with setup guidance and no CLI or link side effects",
            async () => {
                for (const client of [
                    "antigravity",
                    "copilotCli",
                    "dsh",
                    "gemini",
                    "grokbuild",
                    "hermes",
                    "kimi",
                    "mcode",
                    "codebuddy",
                    "opencode",
                    "pi",
                    "omp",
                    "workbuddy",
                    "zcode",
                    "qoder"
                ]) {
                    const { registration, clipboard, cli, opened, messages, state } = setup(
                        {},
                        {
                            pick: client,
                            confirm: "mcp.copyConfig"
                        }
                    );
                    const result = await registration.installClient();
                    assert.strictEqual(result.client, client);
                    assert.strictEqual(result.method, "clipboard");
                    assert.deepStrictEqual(clipboard, [result.snippet]);
                    const spec =
                        client === "dsh"
                            ? YAML.parse(result.snippet)[0].insert[0].config
                            : client === "hermes"
                              ? YAML.parse(result.snippet).mcp_servers.emberprobe
                              : client === "grokbuild"
                                ? {
                                      command: /command = "([^"]+)"/.exec(result.snippet)?.[1],
                                      args: [/args = \["([^"]+)"\]/.exec(result.snippet)?.[1]],
                                      env: { ELECTRON_RUN_AS_NODE: "1" }
                                  }
                                : client === "opencode"
                                  ? JSON.parse(result.snippet).mcp.emberprobe
                                  : client === "zcode"
                                    ? JSON.parse(result.snippet).mcp.servers.emberprobe
                                    : JSON.parse(result.snippet).mcpServers.emberprobe;
                    assert.ok(!Object.hasOwn(spec.env || spec.environment, "EMBERPROBE_WORKSPACE"));
                    const launcherArg =
                        client === "grokbuild" ? JSON.parse(`"${spec.args[0]}"`) : spec.args?.[0] || spec.command[1];
                    assert.ok(fs.existsSync(launcherArg), "the exported launcher exists");
                    const method = "native";
                    assert.ok(
                        state.picks
                            .find((pick) => pick.client === client)
                            .description.startsWith(`mcp.method.${method}`)
                    );
                    assert.ok(messages.at(-1)[1].includes(`mcp.configCopied.${client}`));
                    assert.deepStrictEqual(cli, []);
                    assert.deepStrictEqual(opened, []);
                }
            }
        );

        await scenario("Hide the Cursor link inside Cursor and in remote windows", async () => {
            const inCursor = setup({ cursor: cursorApi() }, { pick: "json" });
            inCursor.registration.register();
            await inCursor.registration.installClient();
            assert.ok(!inCursor.state.picks.some((pick) => pick.client === "cursor"));
            const remote = setup({}, { pick: "json", remoteName: "wsl" });
            await remote.registration.installClient();
            assert.ok(!remote.state.picks.some((pick) => pick.client === "cursor"));
        });

        await scenario("List every client with the actions its state allows", async () => {
            const { registration } = setup();
            const status = await registration.clientStatuses();
            assert.strictEqual(status.type, "mcpClients");
            assert.deepStrictEqual(
                status.clients.map(({ client, state, actions }) => [client, state, actions]),
                CLIENTS.map((client) =>
                    client === "json" ? [client, "manual", ["copy"]] : [client, "notInstalled", ["install"]]
                )
            );
            const inCursor = setup({ cursor: cursorApi() });
            inCursor.registration.register();
            const cursor = await inCursor.registration.clientStatuses();
            assert.ok(!cursor.clients.some((item) => ["cursor", "copilot"].includes(item.client)));
        });

        await scenario("Install, upgrade and remove one client from the sidebar", async () => {
            const state = { executables: { gemini: "/usr/bin/gemini" } };
            const { registration, clientHome, cli, messages } = setup({}, state);
            const read = async () =>
                (await registration.clientStatuses()).clients.find((item) => item.client === "gemini");
            const result = await registration.runClientAction("gemini", "install");
            assert.strictEqual(result.method, "file");
            assert.strictEqual(state.picks, undefined, "the sidebar names the client, so nothing asks for it");
            assert.strictEqual((await read()).state, "installed");

            const file = result.files[0];
            const stale = JSON.parse(fs.readFileSync(file, "utf8"));
            stale.mcpServers.emberprobe.env = { EMBERPROBE_WORKSPACE: "/old" };
            fs.writeFileSync(file, JSON.stringify(stale));
            const outdated = await read();
            assert.deepStrictEqual([outdated.state, outdated.actions], ["outdated", ["upgrade", "uninstall"]]);
            assert.ok(outdated.files[0].startsWith(clientHome));

            await registration.runClientAction("gemini", "upgrade");
            assert.strictEqual((await read()).state, "installed");
            assert.deepStrictEqual(cli, [], "an upgrade merges instead of calling `mcp add`");

            state.confirm = undefined;
            assert.strictEqual(await registration.runClientAction("gemini", "uninstall"), null);
            assert.strictEqual((await read()).state, "installed", "dismissing the dialog removes nothing");

            state.confirm = "mcp.uninstall";
            await registration.runClientAction("gemini", "uninstall");
            assert.strictEqual((await read()).state, "notInstalled");
            assert.ok(messages.some((entry) => entry[0] === "warn" && entry[1].startsWith("mcp.uninstallConfirm")));
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers, {});
        });

        await scenario("Sidebar installs and upgrades write without a dialog or the CLI", async () => {
            const state = { confirm: undefined, executables: { gemini: "/usr/bin/gemini" } };
            const { registration, cli, messages } = setup({}, state);
            for (const action of ["install", "upgrade"]) {
                const result = await registration.runClientAction("gemini", action);
                assert.strictEqual(result.method, "file");
            }
            assert.strictEqual(messages.filter((message) => message[2]?.modal).length, 0);
            assert.ok(messages.some((message) => String(message[1]).startsWith("mcp.nativeInstalled")));
            assert.deepStrictEqual(cli, []);
        });

        await scenario("Show Copilot as built in only where the provider serves it", async () => {
            const { registration } = setup({
                McpStdioServerDefinition,
                lm: { registerMcpServerDefinitionProvider: () => ({ dispose() {} }) }
            });
            registration.register();
            const [first] = (await registration.clientStatuses()).clients;
            assert.deepStrictEqual(first, { client: "copilot", state: "builtin", actions: [], files: [] });
            await assert.rejects(registration.runClientAction("copilot", "install"), /Unknown MCP client action/);
        });

        await scenario("Copy a manual client and an unreadable file's configuration", async () => {
            const { registration, clipboard, clientHome, messages } = setup();
            await registration.runClientAction("json", "copy");
            assert.ok(clipboard[0].includes("mcpServers"));
            assert.ok(messages.at(-1)[1].startsWith("mcp.configCopied:"));

            fs.mkdirSync(path.join(clientHome, ".gemini"), { recursive: true });
            fs.writeFileSync(path.join(clientHome, ".gemini", "settings.json"), '{"secret":"DO_NOT_ECHO",broken}');
            const invalid = (await registration.clientStatuses()).clients.find((item) => item.client === "gemini");
            assert.strictEqual(invalid.state, "invalid");
            assert.deepStrictEqual(invalid.actions, ["copy"]);
            assert.ok(!invalid.error.includes("DO_NOT_ECHO"));
            await registration.runClientAction("gemini", "copy");
            assert.ok(messages.at(-1)[1].startsWith("mcp.configCopied.gemini"));

            fs.mkdirSync(path.join(clientHome, ".cursor"), { recursive: true });
            fs.writeFileSync(path.join(clientHome, ".cursor", "mcp.json"), "{broken");
            const cursor = (await registration.clientStatuses()).clients.find((item) => item.client === "cursor");
            assert.deepStrictEqual([cursor.state, cursor.actions], ["invalid", ["install"]]);
        });

        await scenario("Reject unknown actions and overlapping changes", async () => {
            const { registration } = setup();
            for (const [client, action] of [
                ["gemini", "delete"],
                ["toString", "install"],
                [undefined, "install"]
            ])
                await assert.rejects(registration.runClientAction(client, action), { code: "INVALID_PARAMS" });
            const inCursor = setup({ cursor: cursorApi() });
            inCursor.registration.register();
            await assert.rejects(inCursor.registration.runClientAction("cursor", "install"), {
                code: "INVALID_PARAMS"
            });
            registration.busyClient = "codex";
            await assert.rejects(registration.runClientAction("gemini", "install"), { code: "MCP_BUSY" });
            assert.strictEqual((await registration.clientStatuses()).busy, "codex");
        });

        await scenario("Publish client states after the palette command", async () => {
            const state = { pick: "gemini", confirm: "mcp.install" };
            const { registration, posted } = setup({}, state);
            await registration.installClient();
            const gemini = posted.at(-1).clients.find((item) => item.client === "gemini");
            assert.strictEqual(gemini.state, "installed");
        });

        await scenario("Check the shared launcher without configuring a client or opening the Bridge", async () => {
            const { registration, events, clientHome } = setup(
                {},
                { platform: process.platform, runtime: process.execPath }
            );
            const serverPath = registration.serverPath();
            fs.mkdirSync(path.dirname(serverPath), { recursive: true });
            const source = require.resolve("../src/mcp/server");
            fs.writeFileSync(serverPath, `module.exports = require(${JSON.stringify(source)});\n`);
            await registration.writeLauncher();

            const first = registration.checkConnection();
            const running = registration.connectionCheck;
            const second = registration.checkConnection();
            assert.ok(running);
            assert.strictEqual(registration.connectionCheck, running);
            const [result, duplicate] = await Promise.all([first, second]);
            assert.strictEqual(result.state, "connected");
            assert.strictEqual(duplicate, result);
            assert.strictEqual(registration.connectionCheck, null);
            assert.deepStrictEqual(events, { resolved: 0 });
            assert.ok(!fs.existsSync(clientHome));
        });
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
    console.log("MCP registration tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
