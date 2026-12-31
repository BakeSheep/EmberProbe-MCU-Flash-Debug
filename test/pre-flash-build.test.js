"use strict";

const assert = require("assert");
const path = require("path");
const EventEmitter = require("events");
const { scenario } = require("./helpers/scenario");
const { bindFrontendSettings } = require("../src/services/frontendSettings");
const { runDownload } = require("../src/services/flashCommand");
const { SIDEBAR_ROUTES } = require("../src/controllers/sidebarRoutes");
const {
    isBuildBeforeFlashEnabled,
    isBuildRunning,
    findCmakeBuildDir,
    runPreFlashBuild
} = require("../src/services/preFlashBuild");

function createFakeSpawn({ exitCode = 0, exitSignal = null, error = null, stdout = "", stderr = "" } = {}) {
    const calls = [];
    const spawnFn = (command, args, options) => {
        calls.push({ command, args, options });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => {
            child.signalCode = "SIGTERM";
            child.emit("close", null, "SIGTERM");
        };
        setImmediate(() => {
            if (error) {
                child.emit("error", error);
                return;
            }
            if (stdout) child.stdout.emit("data", Buffer.from(stdout));
            if (stderr) child.stderr.emit("data", Buffer.from(stderr));
            child.exitCode = exitCode;
            child.signalCode = exitSignal;
            child.emit("close", exitCode, exitSignal);
        });
        return child;
    };
    return { spawnFn, calls };
}

function createWorkspaceState(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (key) => map.get(key),
        update: async (key, value) => {
            if (value === undefined) map.delete(key);
            else map.set(key, value);
        }
    };
}

function createDownloadHost({ state, vscode, events = [] }) {
    const notices = new Map();
    const host = {
        _context: { workspaceState: state },
        _notices: {
            revision: 0,
            notify(area, id, notice) {
                this.revision++;
                notices.set(`${area}\n${id}`, notice);
                events.push(["notice", id, notice.level, notice.key || notice.titleKey || ""]);
            },
            clear(area, id) {
                notices.delete(`${area}\n${id}`);
            },
            get(area, id) {
                return notices.get(`${area}\n${id}`);
            }
        },
        _probeCoordinator: {
            assertAvailable() {
                events.push(["probe-assert"]);
            },
            acquire() {
                events.push(["probe-acquire"]);
                return { released: false, release: () => events.push(["probe-release"]) };
            }
        },
        _downloadRunning: false,
        debugLaunch: { starting: false, liveSession: () => null },
        _debugBridge: { hasAnySession: false },
        _agentOps: { readRunning: false },
        _chipInfoRunning: false,
        _sampling: {
            starting: false,
            intent: true,
            running: true,
            session: { id: 1 },
            intervalMs: 50,
            stop: async () => events.push(["sampling-stop"]),
            start: async () => events.push(["sampling-start"])
        },
        _rtt: {
            yieldForRestart: async () => events.push(["rtt-yield"]),
            onSessionsChanged: () => events.push(["rtt-changed"])
        },
        _t: (key) => key,
        _commandContext: () => ({ cwd: "/ws" }),
        _resolveOpenOcdPath: async () => "fake-openocd",
        _probeConnectionService: {
            resolveProbe: async () => "stlink.cfg",
            prepare: async () => ({}),
            recordSuccess: async () => {}
        },
        _firmwareRecord: { record: () => {} },
        _elfView: { refreshBindings: async () => events.push(["elf-refresh"]) },
        _flashService: {
            runner: null,
            download: async () => events.push(["flash"])
        }
    };
    return { host, notices };
}

function createVscodeStub({
    buildBeforeFlash = false,
    explicitSetting = undefined,
    isTrusted = true,
    cmakeTools = null,
    executeCommand = async () => 0,
    workspaceFolders = []
} = {}) {
    const events = [];
    const workspace = {
        isTrusted,
        workspaceFolders,
        saveAll: async (includeUntitled) => {
            events.push(["saveAll", includeUntitled]);
            return true;
        },
        getConfiguration: () => ({
            inspect: (key) =>
                key === "flash.buildBeforeFlash" && explicitSetting !== undefined
                    ? { workspaceValue: explicitSetting }
                    : undefined,
            get: (key, fallback) => {
                if (key === "flash.buildBeforeFlash") {
                    return explicitSetting !== undefined ? explicitSetting : buildBeforeFlash;
                }
                return fallback;
            }
        })
    };
    const vscode = {
        workspace,
        env: { language: "zh-CN" },
        extensions: { getExtension: () => cmakeTools },
        commands: {
            executeCommand: async (...args) => {
                events.push(["cmd", ...args]);
                return executeCommand(...args);
            }
        }
    };
    return { vscode, events };
}

(async () => {
    scenario("findCmakeBuildDir walks up from ELF without escaping workspace root", () => {
        const wsRoot = path.resolve("/repo");
        const cacheDirs = new Set([path.join(wsRoot, "build", "Debug", "CMakeCache.txt")]);
        const found = findCmakeBuildDir(
            path.join(wsRoot, "build", "Debug", "bin", "app.elf"),
            [{ uri: { fsPath: wsRoot } }],
            { existsSync: (p) => cacheDirs.has(p) }
        );
        assert.strictEqual(found, path.join(wsRoot, "build", "Debug"));

        const outsideCache = new Set([path.resolve("/CMakeCache.txt")]);
        const escaped = findCmakeBuildDir(path.join(wsRoot, "app.elf"), [{ uri: { fsPath: wsRoot } }], {
            existsSync: (p) => outsideCache.has(p)
        });
        assert.strictEqual(escaped, "");

        const candidateCache = new Set([path.join(wsRoot, "cmake-build-debug", "CMakeCache.txt")]);
        const fromCandidate = findCmakeBuildDir(path.join(wsRoot, "out", "app.elf"), [{ uri: { fsPath: wsRoot } }], {
            existsSync: (p) => candidateCache.has(p)
        });
        assert.strictEqual(fromCandidate, path.join(wsRoot, "cmake-build-debug"));

        assert.strictEqual(
            findCmakeBuildDir(path.join(wsRoot, "app.elf"), [{ uri: { fsPath: wsRoot } }], {
                existsSync: () => false
            }),
            ""
        );
    });

    await scenario("Run two fixed CMake preset commands and recheck the project between stages", async () => {
        const { vscode } = createVscodeStub({ workspaceFolders: [{ uri: { fsPath: process.cwd() } }] });
        const { calls, spawnFn } = createFakeSpawn();
        const args = { vscode, preset: "Debug", deps: { spawn: spawnFn } };
        await runPreFlashBuild(args);
        assert.deepStrictEqual(
            calls.map((c) => c.args),
            [
                ["--preset", "Debug"],
                ["--build", "--preset", "Debug"]
            ]
        );
        assert.ok(calls.every((c) => c.command === "cmake" && c.options.shell === false));
        let checks = 0;
        await assert.rejects(
            runPreFlashBuild({
                ...args,
                assertCurrent: () => {
                    if (++checks === 2) throw new Error("changed");
                }
            }),
            /changed/
        );
        assert.equal(calls.length, 3);
        let detached = false;
        const cancelled = runPreFlashBuild({
            ...args,
            context: {
                onAbort(fn) {
                    queueMicrotask(fn);
                    return () => {
                        detached = true;
                    };
                }
            }
        });
        await assert.rejects(cancelled, { code: "flash.buildCancelled" });
        assert.equal(detached, true);
        assert.equal(calls.length, 4, "cancelled configure must not launch build");
        const { AgentOperations } = require("../src/services/agentOperations");
        const host = { _t: (key) => key, _configurationStore: { snapshot: () => ({}) } };
        const ops = new AgentOperations(host, { vscode });
        vscode.window = { showWarningMessage: async () => undefined };
        await assert.rejects(ops.buildProject({}), { code: "BUILD_CANCELLED" });
        await assert.rejects(ops.buildProject({ preset: "--foo" }), { code: "INVALID_PARAMS" });
        vscode.window.showWarningMessage = async (_msg, opts, yes) => (opts.modal ? yes : null);
        vscode.workspace.buildBeforeFlash = async () => 0;
        await assert.rejects(
            ops.buildProject({}, undefined, () => {
                throw new Error("stale after prompt");
            }),
            /stale after prompt/
        );
        assert.equal((await ops.buildProject({})).code, 0);
        vscode.workspace.isTrusted = false;
        await assert.rejects(ops.buildProject({}), { code: "BUILD_WORKSPACE_REQUIRED" });
    });
    await scenario("Bind both preset stages and ELF discovery to the selected child project", async () => {
        const fs = require("node:fs");
        const { loadModule } = require("./helpers/load-module");
        const root = fs.realpathSync(fs.mkdtempSync(path.join(require("node:os").tmpdir(), "nested-build-")));
        try {
            const child = path.join(root, "child");
            fs.mkdirSync(child);
            for (const dir of [root, child])
                fs.writeFileSync(
                    path.join(dir, "CMakePresets.json"),
                    JSON.stringify({ configurePresets: [{ name: "Debug" }], buildPresets: [{ name: "Debug" }] })
                );
            const { calls, spawnFn } = createFakeSpawn();
            const { vscode } = createVscodeStub({ workspaceFolders: [{ uri: { fsPath: root } }] });
            const { AgentOperations } = loadModule("src/services/agentOperations.js", {
                "./preFlashBuild": loadModule("src/services/preFlashBuild.js", { child_process: { spawn: spawnFn } })
            });
            const ops = new AgentOperations(
                {
                    _configurationStore: { snapshot: () => ({}) },
                    _agentPermissions: { isAllowed: () => true },
                    _cubemxConfiguration: { projectChoices: async () => ({ iocPath: path.join(child, "demo.ioc") }) },
                    _elfView: {
                        refreshBindings: async () => {
                            throw new Error("index failed");
                        }
                    }
                },
                { vscode }
            );
            ops.discoverProject = async (dir) => ({ elf: path.join(dir, "app.elf") });
            for (const args of [{}, { preset: "Debug" }, { directory: "child", preset: "Debug" }]) {
                const result = await ops.buildProject(args);
                assert.deepStrictEqual(result.elfCandidates, [path.join(child, "app.elf")]);
                assert.equal(result.warnings[0].stage, "elfIndex");
            }
            await assert.rejects(ops.buildProject({ directory: ".." }), { code: "PATH_OUTSIDE_WORKSPACE" });
            assert.equal(calls.length, 6);
            assert.ok(calls.every((call) => call.options.cwd === child));
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
    await scenario("Refuse replacement of the approved IDE folder before save or between preset stages", async () => {
        const fs = require("fs"),
            os = require("os");
        const { loadModule } = require("./helpers/load-module");
        const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "build-identity-")));
        try {
            for (const duringPrompt of [true, false]) {
                const root = path.join(base, String(duringPrompt));
                fs.mkdirSync(root);
                const replace = () => {
                    fs.renameSync(root, root + "-old");
                    fs.mkdirSync(root);
                };
                const { vscode, events } = createVscodeStub({ workspaceFolders: [{ uri: { fsPath: root } }] });
                vscode.window = {
                    showWarningMessage: async (_msg, _opts, yes) => {
                        if (duringPrompt) replace();
                        return yes;
                    }
                };
                const { calls, spawnFn } = createFakeSpawn();
                const host = { _configurationStore: { snapshot: () => ({}) }, _t: (k) => k };
                const stub = loadModule("src/services/preFlashBuild.js", {
                    child_process: {
                        spawn(...args) {
                            replace();
                            return spawnFn(...args);
                        }
                    }
                });
                const BoundOps = loadModule("src/services/agentOperations.js", {
                    "./preFlashBuild": stub
                }).AgentOperations;
                await assert.rejects(new BoundOps(host, { vscode }).buildProject({ preset: "Debug" }), {
                    code: "CONTEXT_STALE"
                });
                assert.equal(calls.length, duringPrompt ? 0 : 1);
                if (duringPrompt) assert.deepEqual(events, []);
            }
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });
    await scenario("CLI fallback only builds in the most specific workspace containing the ELF", async () => {
        const parent = path.resolve("projects");
        const selected = path.join(parent, "device");
        const other = path.resolve("another");
        const elfPath = path.join(selected, "out", "app.elf");
        const { vscode } = createVscodeStub({ workspaceFolders: [other, parent, selected] });
        const { calls, spawnFn } = createFakeSpawn();
        const caches = new Set([path.join(other, "build"), parent, path.join(selected, "build")]);
        const run = () =>
            runPreFlashBuild({
                host: {},
                vscode,
                elfPath,
                deps: { existsSync: (file) => caches.has(path.dirname(file)), spawn: spawnFn }
            });
        assert.strictEqual((await run()).buildDir, path.join(selected, "build"));
        caches.delete(path.join(selected, "build"));
        await assert.rejects(run(), { code: "flash.buildDirNotFound" });
        caches.delete(parent);
        await assert.rejects(run(), { code: "flash.buildDirNotFound" });
        assert.strictEqual(calls.length, 1);
    });

    await scenario("runPreFlashBuild rejects untrusted workspaces before saving or spawning", async () => {
        const { vscode, events } = createVscodeStub({ isTrusted: false });
        const host = {};
        await assert.rejects(() => runPreFlashBuild({ host, vscode, elfPath: "/ws/build/app.elf" }), {
            i18nKey: "flash.buildUntrusted"
        });
        assert.deepStrictEqual(events, []);
        assert.strictEqual(isBuildRunning(host), false);
    });

    await scenario("runPreFlashBuild prefers CMake Tools and maps exit codes", async () => {
        let activated = false;
        const cmakeTools = {
            isActive: false,
            activate: async () => {
                activated = true;
            }
        };
        const ok = createVscodeStub({ cmakeTools, executeCommand: async () => 0 });
        const res = await runPreFlashBuild({ host: {}, vscode: ok.vscode, elfPath: "/ws/build/app.elf" });
        assert.strictEqual(activated, true);
        assert.deepStrictEqual(res, { tool: "cmake-tools", stage: "build", exitCode: 0, code: 0 });
        assert.deepStrictEqual(ok.events, [
            ["saveAll", false],
            ["cmd", "cmake.build"]
        ]);

        const failed = createVscodeStub({ cmakeTools, executeCommand: async () => 2 });
        await assert.rejects(
            () => runPreFlashBuild({ host: {}, vscode: failed.vscode, elfPath: "/ws/build/app.elf" }),
            {
                i18nKey: "flash.buildFailed",
                i18nParams: { code: 2 }
            }
        );

        const wsRoot = path.resolve("/ws-presets");
        const presetsFile = path.join(wsRoot, "CMakePresets.json");
        const presetsJson = JSON.stringify({
            version: 3,
            configurePresets: [
                { name: "default", hidden: true },
                { name: "debug_GCC_STM32C593RGT6" },
                { name: "release_GCC_STM32C593RGT6" }
            ],
            buildPresets: [{ name: "debug_GCC_STM32C593RGT6", configurePreset: "debug_GCC_STM32C593RGT6" }]
        });
        const failedNoPreset = createVscodeStub({
            cmakeTools,
            workspaceFolders: [{ uri: { fsPath: wsRoot } }],
            executeCommand: async () => -1
        });
        await assert.rejects(
            () =>
                runPreFlashBuild({
                    host: {},
                    vscode: failedNoPreset.vscode,
                    elfPath: path.join(wsRoot, "build/app.elf"),
                    deps: {
                        existsSync: (p) => p === presetsFile,
                        readFileSync: (p) => {
                            assert.strictEqual(p, presetsFile);
                            return presetsJson;
                        }
                    }
                }),
            (error) => {
                assert.strictEqual(error.code, "flash.buildFailed");
                assert.strictEqual(error.details.tool, "cmake-tools");
                assert.strictEqual(error.details.exitCode, -1);
                assert.deepStrictEqual(error.details.availablePresets, ["debug_GCC_STM32C593RGT6"]);
                assert.match(error.details.diagnosticTail, /debug_GCC_STM32C593RGT6/);
                assert.match(error.details.diagnosticTail, /exit code -1/);
                return true;
            }
        );

        const cancelled = createVscodeStub({ cmakeTools, executeCommand: async () => undefined });
        await assert.rejects(
            () => runPreFlashBuild({ host: {}, vscode: cancelled.vscode, elfPath: "/ws/build/app.elf" }),
            { i18nKey: "flash.buildCancelled" }
        );
    });

    await scenario("runPreFlashBuild falls back to cmake --build and handles ENOENT / missing cache", async () => {
        const wsRoot = path.resolve("/ws");
        const buildDir = path.join(wsRoot, "build");
        const { vscode } = createVscodeStub({ workspaceFolders: [{ uri: { fsPath: wsRoot } }] });
        const okSpawn = createFakeSpawn({ exitCode: 0, stdout: "built\n" });
        const result = await runPreFlashBuild({
            host: {},
            vscode,
            elfPath: path.join(buildDir, "app.elf"),
            deps: {
                existsSync: (p) => p === path.join(buildDir, "CMakeCache.txt"),
                spawn: okSpawn.spawnFn
            }
        });
        assert.deepStrictEqual(result, {
            tool: "cmake-cli",
            stage: "build",
            buildDir,
            exitCode: 0,
            code: 0,
            diagnosticTail: "built"
        });
        assert.deepStrictEqual(okSpawn.calls, [
            { command: "cmake", args: ["--build", buildDir], options: { cwd: buildDir, shell: false } }
        ]);

        // Failure carries stage, exitCode, buildDir and sanitized diagnosticTail (stripping Bearer tokens).
        const failSpawn = createFakeSpawn({
            exitCode: 2,
            stderr: `\x1b[31merror: TOKEN="TEST_VALUE" API_KEY='DEMO VALUE' token=secret123 Bearer abc.def ${path.join(wsRoot, "main.c")}:10: undeclared\x1b[0m\n`
        });
        await assert.rejects(
            () =>
                runPreFlashBuild({
                    host: {},
                    vscode,
                    elfPath: path.join(buildDir, "app.elf"),
                    deps: {
                        existsSync: (p) => p === path.join(buildDir, "CMakeCache.txt"),
                        spawn: failSpawn.spawnFn
                    }
                }),
            (error) => {
                assert.strictEqual(error.code, "flash.buildFailed");
                assert.strictEqual(error.details.stage, "build");
                assert.strictEqual(error.details.exitCode, 2);
                assert.strictEqual(error.details.buildDir, buildDir);
                assert.ok(error.details.diagnosticTail.includes("main.c:10: undeclared"));
                assert.doesNotMatch(error.details.diagnosticTail, /TEST_VALUE|DEMO|VALUE|secret123/);
                assert.ok(!error.details.diagnosticTail.includes("abc.def"));
                return true;
            }
        );

        const enoent = createFakeSpawn({ error: Object.assign(new Error("spawn cmake ENOENT"), { code: "ENOENT" }) });
        await assert.rejects(
            () =>
                runPreFlashBuild({
                    host: {},
                    vscode,
                    elfPath: path.join(buildDir, "app.elf"),
                    deps: {
                        existsSync: (p) => p === path.join(buildDir, "CMakeCache.txt"),
                        spawn: enoent.spawnFn
                    }
                }),
            { i18nKey: "flash.buildCommandMissing" }
        );

        await assert.rejects(
            () =>
                runPreFlashBuild({
                    host: {},
                    vscode,
                    elfPath: path.join(wsRoot, "app.elf"),
                    deps: { existsSync: () => false }
                }),
            { i18nKey: "flash.buildDirNotFound" }
        );
    });

    await scenario("runPreFlashBuild saves only dirty documents inside the authorized workspace", async () => {
        const wsRoot = path.resolve("/ws-a");
        const otherRoot = path.resolve("/ws-b");
        const saved = [];
        const textDocuments = [
            {
                isDirty: true,
                isUntitled: false,
                uri: { fsPath: path.join(wsRoot, "src", "main.c") },
                save: async () => {
                    saved.push("ws-a/main.c");
                    return true;
                }
            },
            {
                isDirty: true,
                isUntitled: false,
                uri: { fsPath: path.join(otherRoot, "other.c") },
                save: async () => {
                    saved.push("ws-b/other.c");
                    return true;
                }
            }
        ];
        const { vscode } = createVscodeStub({ workspaceFolders: [{ uri: { fsPath: wsRoot } }] });
        vscode.workspace.textDocuments = textDocuments;
        vscode.workspace.saveAll = async () => assert.fail("must not call global saveAll when textDocuments exist");
        const buildDir = path.join(wsRoot, "build");
        const okSpawn = createFakeSpawn({ exitCode: 0, stdout: "ok\n" });
        await runPreFlashBuild({
            host: {},
            vscode,
            elfPath: path.join(buildDir, "app.elf"),
            deps: { existsSync: (p) => p === path.join(buildDir, "CMakeCache.txt"), spawn: okSpawn.spawnFn }
        });
        assert.deepStrictEqual(saved, ["ws-a/main.c"], "must not save dirty documents from other workspaces");

        // Untitled dirty document aborts with flash.saveFailed.
        textDocuments.push({ isDirty: true, isUntitled: true, save: async () => true });
        await assert.rejects(
            () =>
                runPreFlashBuild({
                    host: {},
                    vscode,
                    elfPath: path.join(buildDir, "app.elf"),
                    deps: { existsSync: (p) => p === path.join(buildDir, "CMakeCache.txt"), spawn: okSpawn.spawnFn }
                }),
            { code: "flash.saveFailed" }
        );
    });

    await scenario("runDownload runs CMake build before interrupting RTT/sampling and guards concurrency", async () => {
        const events = [];
        let releaseBuild;
        const buildGate = new Promise((resolve) => {
            releaseBuild = resolve;
        });
        const state = createWorkspaceState({
            "mcu.elfPath": "/ws/build/app.elf",
            "mcu.debugger": "stlink.cfg",
            "mcu.mcuCore": "stm32f4x.cfg"
        });
        const { vscode } = createVscodeStub({
            buildBeforeFlash: true,
            cmakeTools: { isActive: true },
            executeCommand: async () => {
                events.push(["build-start"]);
                await buildGate;
                events.push(["build-done"]);
                return 0;
            }
        });
        bindFrontendSettings(vscode, state);
        const { host } = createDownloadHost({ state, vscode, events });

        const first = runDownload(host, vscode);
        await new Promise((resolve) => setImmediate(resolve));
        assert.strictEqual(isBuildRunning(host), true);
        assert.strictEqual(
            events.some(([name]) => name === "rtt-yield" || name === "sampling-stop" || name === "probe-acquire"),
            false,
            "build must not interrupt RTT or sampling"
        );
        assert.strictEqual(await runDownload(host, vscode), false);
        assert.strictEqual(host._notices.get("flash", "download-busy").key, "flash.buildBusy");

        releaseBuild();
        assert.strictEqual(await first, true);
        const buildIdx = events.findIndex(([name]) => name === "build-done");
        const rttIdx = events.findIndex(([name]) => name === "rtt-yield");
        const flashIdx = events.findIndex(([name]) => name === "flash");
        assert.ok(buildIdx >= 0 && rttIdx > buildIdx && flashIdx > rttIdx);
        assert.strictEqual(isBuildRunning(host), false);
    });

    await scenario("A failed save cancels the build before CMake, RTT or probe access", async () => {
        const state = createWorkspaceState({ "mcu.elfPath": "/ws/build/app.elf" });
        const { vscode, events } = createVscodeStub({ buildBeforeFlash: true, cmakeTools: { isActive: true } });
        vscode.workspace.saveAll = async () => false;
        const { host } = createDownloadHost({ state, vscode, events });
        await assert.rejects(runDownload(host, vscode), { i18nKey: "flash.saveFailed" });
        assert(!isBuildRunning(host));
        assert(events.every(([event]) => event === "notice"));
    });

    await scenario("Build completion cannot redirect the original download", async () => {
        for (const key of [
            "mcu.elfPath",
            "mcu.mcuCore",
            "mcu.debugger",
            "mcu.nearDapSelection",
            "backend",
            "fallback",
            "generation",
            "probe",
            "mcu.preference.probeRsChip"
        ]) {
            const state = createWorkspaceState({
                "mcu.elfPath": "/ws/build/app.elf",
                "mcu.debugger": "stlink.cfg",
                "mcu.mcuCore": "stm32f4x.cfg"
            });
            let backend = "openocd";
            let generation = 1;
            let probeSerial = "1";
            const { vscode, events } = createVscodeStub({
                buildBeforeFlash: true,
                cmakeTools: { isActive: true },
                executeCommand: async () => {
                    if (key === "backend" || key === "fallback") backend = "probe-rs";
                    else if (key === "generation") generation++;
                    else if (key === "probe") probeSerial = "2";
                    else await state.update(key, "/ws/other.elf");
                    return 0;
                }
            });
            bindFrontendSettings(vscode, state);
            const { host } = createDownloadHost({ state, vscode, events });
            host._probeConnectionService.getSuccessfulConnection = () => ({ source: "user", probeSerial });
            host._backendRouter = {
                requireOperation: () => ({
                    backend: { id: backend },
                    generation,
                    facet: { download: host._flashService.download }
                }),
                assertOperationCurrent(operation) {
                    if (operation.backend.id !== backend || operation.generation !== generation)
                        throw Object.assign(new Error("stale operation"), { code: "PROBE_CONFIGURATION_CHANGED" });
                }
            };
            if (key === "fallback") {
                delete host._backendRouter;
                host._samplingConfiguration = { assertAvailable() {}, status: () => ({ backend }) };
            }
            await assert.rejects(runDownload(host, vscode), { code: "PROBE_CONFIGURATION_CHANGED" }, key);
            assert(
                !events.some(([event]) => ["rtt-yield", "sampling-stop", "probe-acquire", "flash"].includes(event)),
                key
            );
        }
    });

    await scenario("runDownload aborts without interrupting sampling when build fails", async () => {
        const events = [];
        const state = createWorkspaceState({
            "mcu.elfPath": "/ws/build/app.elf",
            "mcu.debugger": "stlink.cfg",
            "mcu.mcuCore": "stm32f4x.cfg"
        });
        const { vscode } = createVscodeStub({
            buildBeforeFlash: true,
            cmakeTools: { isActive: true },
            executeCommand: async () => 1
        });
        bindFrontendSettings(vscode, state);
        const { host } = createDownloadHost({ state, vscode, events });

        await assert.rejects(() => runDownload(host, vscode), { i18nKey: "flash.buildFailed" });
        assert.strictEqual(
            events.some(([name]) => name === "rtt-yield" || name === "sampling-stop" || name === "flash"),
            false
        );
        assert.strictEqual(host._notices.get("flash", "mcu-vscode.download").titleKey, "notice.buildFailed");
    });

    await scenario("runDownload re-checks debug busy state after build finishes", async () => {
        const events = [];
        const state = createWorkspaceState({
            "mcu.elfPath": "/ws/build/app.elf",
            "mcu.debugger": "stlink.cfg",
            "mcu.mcuCore": "stm32f4x.cfg"
        });
        let host;
        const { vscode } = createVscodeStub({
            buildBeforeFlash: true,
            cmakeTools: { isActive: true },
            executeCommand: async () => {
                host._debugBridge.hasAnySession = true;
                return 0;
            }
        });
        bindFrontendSettings(vscode, state);
        ({ host } = createDownloadHost({ state, vscode, events }));

        assert.strictEqual(await runDownload(host, vscode), false);
        assert.strictEqual(
            events.some(([name]) => name === "flash" || name === "rtt-yield"),
            false
        );
        assert.strictEqual(host._notices.get("flash", "mcu-vscode.download").key, "msg.debugBusyForDownload");
    });

    await scenario(
        "Enabling deployment during RTT handoff blocks single-ELF flashing even without a build",
        async () => {
            const state = createWorkspaceState({
                "mcu.elfPath": "/ws/build/app.elf",
                "mcu.debugger": "stlink.cfg",
                "mcu.mcuCore": "stm32f4x.cfg"
            });
            const { vscode, events } = createVscodeStub({ buildBeforeFlash: false });
            bindFrontendSettings(vscode, state);
            const { host } = createDownloadHost({ state, vscode, events });
            host._deploymentController = { preflightForFlash: async () => null };
            host._rtt.yieldForRestart = () => state.update("deployment.activeProfileId", "new-profile");
            await assert.rejects(runDownload(host, vscode), { code: "PROBE_CONFIGURATION_CHANGED" });
            assert.ok(!events.some(([name]) => name === "flash"));
        }
    );

    await scenario("runDownload skips build when disabled", async () => {
        const events = [];
        const state = createWorkspaceState({
            "mcu.elfPath": "/ws/build/app.elf",
            "mcu.debugger": "stlink.cfg",
            "mcu.mcuCore": "stm32f4x.cfg"
        });
        const { vscode } = createVscodeStub({
            buildBeforeFlash: false,
            cmakeTools: { isActive: true },
            executeCommand: async () => {
                events.push(["should-not-build"]);
                return 0;
            }
        });
        bindFrontendSettings(vscode, state);
        const { host } = createDownloadHost({ state, vscode, events });

        assert.strictEqual(await runDownload(host, vscode), true);
        assert.strictEqual(
            events.some(([name]) => name === "should-not-build"),
            false
        );
    });

    await scenario("setBuildBeforeFlash persists preference and reports setting conflict", async () => {
        const state = createWorkspaceState();
        const { vscode } = createVscodeStub({ buildBeforeFlash: false });
        bindFrontendSettings(vscode, state);
        const posted = [];
        const { host } = createDownloadHost({ state, vscode });

        await SIDEBAR_ROUTES.setBuildBeforeFlash({ host, vscode, post: (m) => posted.push(m) }, { enabled: true });
        assert.strictEqual(isBuildBeforeFlashEnabled(vscode), true);
        assert.deepStrictEqual(posted.at(-1), { type: "buildBeforeFlashStatus", enabled: true });

        const locked = createVscodeStub({ explicitSetting: false });
        bindFrontendSettings(locked.vscode, state);
        const lockedPosted = [];
        await SIDEBAR_ROUTES.setBuildBeforeFlash(
            { host, vscode: locked.vscode, post: (m) => lockedPosted.push(m) },
            { enabled: true }
        );
        assert.strictEqual(host._notices.get("flash", "build-before-flash").level, "error");
        assert.deepStrictEqual(lockedPosted.at(-1), { type: "buildBeforeFlashStatus", enabled: false });
    });

    console.log("Pre-flash CMake build tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
