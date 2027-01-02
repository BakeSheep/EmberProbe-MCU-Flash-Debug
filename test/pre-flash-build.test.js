"use strict";

const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { minimalElf } = require("./helpers/elf-fixture");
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

function createFakeSpawn({ exitCode = 0, exitSignal = null, error = null, stdout = "", stderr = "", pid } = {}) {
    const calls = [];
    const spawnFn = (command, args, options) => {
        calls.push({ command, args, options });
        const child = new EventEmitter();
        if (pid !== undefined) child.pid = pid;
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
    make = null,
    root = undefined,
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
        getWorkspaceFolder: () => (root ? { uri: { fsPath: root } } : undefined),
        getConfiguration: (_, resource) => ({
            inspect: (key) =>
                key === "flash.buildBeforeFlash" && explicitSetting !== undefined
                    ? { workspaceValue: explicitSetting }
                    : undefined,
            get: (key, fallback) => {
                if (key === "flash.make" && resource?.fsPath === root) return make;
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
        Uri: { file: (fsPath) => ({ fsPath }) },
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

    await scenario(
        "syncWorkspace saves dirty workspace docs (skipping untitled) and refreshes ELF bindings",
        async () => {
            const wsRoot = path.resolve("/ws-sync");
            const otherRoot = path.resolve("/ws-other");
            const saved = [];
            let elfRefreshed = 0;
            const { vscode } = createVscodeStub({ workspaceFolders: [{ uri: { fsPath: wsRoot } }] });
            vscode.workspace.textDocuments = [
                {
                    isDirty: true,
                    isUntitled: false,
                    uri: { fsPath: path.join(wsRoot, "src", "main.c") },
                    save: async () => {
                        saved.push("main.c");
                        return true;
                    }
                },
                {
                    isDirty: true,
                    isUntitled: true,
                    uri: { fsPath: "" },
                    save: async () => assert.fail("untitled buffers must be skipped")
                },
                {
                    isDirty: true,
                    isUntitled: false,
                    uri: { fsPath: path.join(otherRoot, "other.c") },
                    save: async () => assert.fail("other workspace docs must not be saved")
                }
            ];
            const { AgentOperations } = require("../src/services/agentOperations");
            const host = {
                _configurationStore: { snapshot: () => ({ elf: path.join(wsRoot, "build", "app.elf") }), revision: 2 },
                _elfService: { cache: { elf: { sha256: "d".repeat(64) } } },
                _elfView: {
                    refreshBindings: async () => {
                        elfRefreshed++;
                    }
                }
            };
            const ops = new AgentOperations(host, { vscode });
            const result = await ops.syncWorkspace({ saveDocuments: true, refreshElf: true });
            assert.deepStrictEqual(saved, ["main.c"]);
            assert.strictEqual(result.saved, true);
            assert.strictEqual(result.savedDocuments, 1);
            assert.strictEqual(result.skippedUntitled, 1);
            assert.strictEqual(result.refreshed, true);
            assert.strictEqual(result.elfSha256, "d".repeat(64));
            assert.strictEqual(elfRefreshed, 1);
            await assert.rejects(ops.syncWorkspace({ saveDocuments: false, refreshElf: false }), {
                code: "INVALID_PARAMS"
            });
            vscode.workspace.isTrusted = false;
            await assert.rejects(ops.syncWorkspace({ saveDocuments: true }), { code: "WORKSPACE_UNTRUSTED" });
        }
    );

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
            {
                command: "cmake",
                args: ["--build", buildDir],
                options: { cwd: buildDir, shell: false, windowsHide: true }
            }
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
                assert.deepStrictEqual(error.i18nParams, { code: 2, tool: "CMake" });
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

    await scenario(
        "Make uses the selected workspace, one goal and the selected output even with CMake Tools",
        async () => {
            const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ep-make-")));
            try {
                const cwd = path.join(root, "my firmware");
                fs.mkdirSync(cwd);
                const elfPath = path.join(cwd, "board.elf");
                const make = { cwd: "my firmware", target: "release", elf: "board.elf" };
                const { vscode, events } = createVscodeStub({ make, root, cmakeTools: { isActive: true } });
                const host = {};
                const run = (fake, extra = {}) =>
                    runPreFlashBuild({ host, vscode, elfPath, ...extra, deps: { spawn: fake.spawnFn, ...extra.deps } });
                const ok = createFakeSpawn();
                await assert.rejects(run(ok), { code: "flash.makeFileMissing" });
                if (process.platform !== "win32") {
                    fs.symlinkSync(path.join(cwd, "missing-target"), path.join(cwd, "Makefile"));
                    await assert.rejects(run(ok), { code: "flash.makeFileMissing" });
                    fs.unlinkSync(path.join(cwd, "Makefile"));
                }
                fs.writeFileSync(path.join(cwd, "Makefile"), "");
                for (const target of ["-f", "--eval=abc", "x=y", "a b", "a;echo", "x\ncat", 42]) {
                    make.target = target;
                    await assert.rejects(run(ok), { code: "flash.makeConfig" });
                }
                make.target = "release";
                make.cwd = "..";
                await assert.rejects(run(ok), { code: "flash.makeConfig" });
                make.cwd = "my firmware/Makefile/sub";
                await assert.rejects(run(ok), { code: "flash.makeConfig" });
                make.cwd = "my firmware";
                make.elf = "Makefile/board.elf";
                await assert.rejects(run(ok), { code: "flash.makeElf" });
                make.elf = "other.elf";
                await assert.rejects(run(ok), { code: "flash.makeElf" });
                make.elf = "board.elf";
                if (process.platform !== "win32") {
                    fs.symlinkSync(path.join(cwd, "Makefile"), elfPath);
                    await assert.rejects(run(ok), { code: "flash.makeElf" });
                    fs.unlinkSync(elfPath);
                }
                assert.strictEqual(ok.calls.length, 0);
                const terminalOutput = [];
                vscode.window = { createTerminal() {} };
                host._flashService = {
                    runner: {
                        acquireTerminal: () => ({
                            writeEmitter: { fire: (chunk) => terminalOutput.push(chunk) }
                        })
                    }
                };
                await assert.rejects(run(ok), { code: "flash.makeElf" });
                assert(terminalOutput.some((line) => line.includes("Make build output is missing or invalid")));
                fs.writeFileSync(elfPath, "not firmware");
                await assert.rejects(run(ok), { code: "flash.makeElf" });
                fs.writeFileSync(elfPath, minimalElf());
                assert.deepStrictEqual(await run(ok), {
                    tool: "make",
                    stage: "build",
                    buildDir: cwd,
                    exitCode: 0,
                    code: 0
                });
                assert.deepStrictEqual(ok.calls.at(-1), {
                    command: "make",
                    args: ["-f", "Makefile", "--", "release"],
                    options: { cwd, shell: false, windowsHide: true, detached: process.platform !== "win32" }
                });
                if (process.platform === "win32") {
                    const lowerRoot = root[0].toLowerCase() + root.slice(1);
                    const upperElf = elfPath[0].toUpperCase() + elfPath.slice(1);
                    const driveStub = createVscodeStub({ make, root: lowerRoot });
                    assert.deepStrictEqual(
                        await runPreFlashBuild({
                            host: {},
                            vscode: driveStub.vscode,
                            elfPath: upperElf,
                            deps: { spawn: ok.spawnFn }
                        }),
                        { tool: "make", stage: "build", buildDir: cwd, exitCode: 0, code: 0 }
                    );
                }
                delete make.target;
                await run(ok);
                assert.deepStrictEqual(ok.calls.at(-1).args, ["-f", "Makefile"]);

                // Keep both spellings where possible. Otherwise replace the file to change its stored case.
                const lower = path.join(cwd, "makefile");
                if (fs.existsSync(lower)) fs.unlinkSync(path.join(cwd, "Makefile"));
                fs.writeFileSync(lower, "");
                await run(ok);
                assert.deepStrictEqual(ok.calls.at(-1).args, ["-f", "makefile"]);
                fs.writeFileSync(path.join(cwd, "GNUmakefile"), "");
                await run(ok);
                assert.deepStrictEqual(ok.calls.at(-1).args, ["-f", "GNUmakefile"]);

                await assert.rejects(run(createFakeSpawn({ exitCode: 2, stderr: "make: *** Error 2\n" })), (error) => {
                    assert.strictEqual(error.code, "flash.buildFailed");
                    assert.deepStrictEqual(error.i18nParams, { code: 2, tool: "Make" });
                    assert.strictEqual(error.details.exitCode, 2);
                    assert.ok(error.details.diagnosticTail.includes("Error 2"));
                    return true;
                });
                await assert.rejects(run(createFakeSpawn({ error: { code: "ENOENT" } })), {
                    code: "flash.makeMissing"
                });
                await assert.rejects(run(createFakeSpawn({ exitSignal: "SIGTERM" })), { code: "flash.buildCancelled" });

                let releaseKill;
                const kills = [];
                const killTree = (pid, platform) => {
                    kills.push([pid, platform]);
                    return new Promise((resolve) => {
                        releaseKill = resolve;
                    });
                };
                const terminal = new AbortController();
                host._flashService = { runner: { acquireTerminal: () => ({ signal: terminal.signal }) } };
                const spawned = createFakeSpawn({ pid: 4242 });
                const pending = run(spawned, { deps: { killTree } });
                while (!spawned.calls.length) await Promise.resolve();
                assert(isBuildRunning(host));
                terminal.abort();
                await Promise.resolve();
                assert.deepStrictEqual(kills, [[4242, process.platform]]);
                assert(isBuildRunning(host), "active build guard must stay held until killTree finishes");
                releaseKill();
                await assert.rejects(pending, { code: "flash.buildCancelled" });
                assert(!events.some(([event]) => event === "cmd"));
                assert(!isBuildRunning(host));

                // Missing ELF with valid Make config reports flash.makeElf, while non-object Make config reports flash.makeConfig.
                const noElfStub = createVscodeStub({ make });
                noElfStub.vscode.workspace.getConfiguration = () => ({
                    get: (key) => (key === "flash.make" ? make : false)
                });
                await assert.rejects(
                    runPreFlashBuild({ host: {}, vscode: noElfStub.vscode, elfPath: "", deps: { spawn: ok.spawnFn } }),
                    { code: "flash.makeElf" }
                );
                const badTypeStub = createVscodeStub({ make: "invalid", root });
                await assert.rejects(
                    runPreFlashBuild({ host: {}, vscode: badTypeStub.vscode, elfPath, deps: { spawn: ok.spawnFn } }),
                    { code: "flash.makeConfig" }
                );

                vscode.workspace.buildBeforeFlash = async (file) => {
                    assert.strictEqual(file, elfPath);
                    return 0;
                };
                assert.strictEqual((await run(ok)).tool, "cmake-tools");
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    );

    await scenario("Make never runs or interrupts sampling after a trust or selection change", async () => {
        const root = path.resolve("project");
        const make = { cwd: ".", elf: "app.elf" };
        const state = createWorkspaceState({ "mcu.elfPath": path.join(root, "app.elf") });
        const { vscode, events } = createVscodeStub({ root, make, buildBeforeFlash: true });
        const { host } = createDownloadHost({ state, vscode, events });
        vscode.workspace.saveAll = async () => {
            vscode.workspace.isTrusted = false;
        };
        await assert.rejects(runDownload(host, vscode), { code: "flash.buildUntrusted" });
        vscode.workspace.isTrusted = true;
        vscode.workspace.saveAll = async () => {
            vscode.workspace.getConfiguration = () => ({ get: () => null });
        };
        await assert.rejects(runDownload(host, vscode), { code: "flash.selectionChanged" });
        assert(events.every(([event]) => event === "notice"));
        assert(!isBuildRunning(host));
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

    await scenario("save and build the ELF's innermost workspace, aborting on save failure", async () => {
        const roots = ["/other", "/firmware", "/firmware/board"].map((p) => path.resolve(p));
        const { vscode, events } = createVscodeStub({
            workspaceFolders: roots.map((fsPath) => ({ uri: { fsPath } })),
            cmakeTools: { isActive: true }
        });
        const saved = [];
        let ok = true;
        vscode.workspace.textDocuments = roots.map((root) => ({
            uri: { fsPath: path.join(root, "main.c") },
            isDirty: true,
            save: async () => {
                saved.push(root);
                return ok;
            }
        }));
        const buildDir = path.join(roots[2], "build");
        const child = createFakeSpawn();
        const run = () =>
            runPreFlashBuild({
                host: {},
                vscode,
                elfPath: path.join(buildDir, "app.elf"),
                deps: { existsSync: (file) => file === path.join(buildDir, "CMakeCache.txt"), spawn: child.spawnFn }
            });
        assert.strictEqual((await run()).buildDir, buildDir);
        assert.deepStrictEqual(saved, [roots[2]]);
        assert.ok(!events.some(([kind]) => kind === "cmd"), "an unscoped command can build another active project");
        ok = false;
        await assert.rejects(run(), { code: "flash.saveFailed" });
        assert.strictEqual(child.calls.length, 1);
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

    console.log("Pre-flash build tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
