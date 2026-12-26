"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { FakeClock } = require("./helpers/fake-clock");
const { waitFor } = require("./helpers/wait");
const { loadModule } = require("./helpers/load-module");
const { scenario } = require("./helpers/scenario");
const { buildStldrFixture, writeLoadableElf } = require("./helpers/stldr-fixture");
const {
    findTrustMatch,
    saveTrustEntry,
    revokeTrustedLoader,
    promptToTrustLoader
} = require("../src/deployment/trustStore");
const { suggestBootSizeFromApp, serializeProfile, runDeploymentWizard } = require("../src/deployment/wizard");
const { DeploymentController } = require("../src/services/deploymentController");
const { FirmwareRecord } = require("../src/services/firmwareRecord");
const { validateDebugConfiguration } = require("../src/services/debugConfiguration");
const { normalizeProfile } = require("../src/deployment/schema");
const { DebugImages } = require("../src/services/debugImages");
const { DebugLaunch } = require("../src/services/debugLaunch");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { runDownload } = require("../src/services/flashCommand");

function createFakeVscode(workspaceDir, { isTrusted = true, globalTrust = [], workspaceTrust = [] } = {}) {
    let globalVal = [...globalTrust];
    let workspaceVal = [...workspaceTrust];
    const warnings = [];
    const infos = [];
    let nextWarningChoice = null;
    let nextInfoChoice = null;
    const vscode = {
        RelativePattern: class {
            constructor(folder, pattern) {
                this.pattern = pattern;
            }
        },
        ConfigurationTarget: { Global: 1, Workspace: 2 },
        Uri: { file: (p) => ({ scheme: "file", fsPath: p }) },
        workspace: {
            isTrusted,
            workspaceFolders: workspaceDir ? [{ uri: { scheme: "file", fsPath: workspaceDir } }] : [],
            getConfiguration: () => ({
                get: (key, fallback) => {
                    if (key === "trustedExternalFlash") return workspaceVal.length ? workspaceVal : globalVal;
                    if (key === "flash.buildBeforeFlash") return vscode.__buildBeforeFlash === true;
                    return fallback;
                },
                inspect: (key) =>
                    key === "trustedExternalFlash"
                        ? { globalValue: globalVal, workspaceValue: workspaceVal }
                        : { globalValue: undefined, workspaceValue: undefined },
                update: async (key, val, target) => {
                    if (key === "trustedExternalFlash") {
                        if (target === 1) globalVal = Array.isArray(val) ? val : [];
                        else workspaceVal = Array.isArray(val) ? val : [];
                    }
                }
            })
        },
        window: {
            showWarningMessage: async (msg, opts, ...buttons) => {
                warnings.push({ msg, opts, buttons });
                return typeof nextWarningChoice === "function"
                    ? nextWarningChoice(buttons, msg, opts)
                    : nextWarningChoice;
            },
            showInformationMessage: async (msg, opts, ...buttons) => {
                infos.push({ msg, opts, buttons });
                return typeof nextInfoChoice === "function" ? nextInfoChoice(buttons, msg, opts) : nextInfoChoice;
            }
        },
        env: { clipboard: { writeText: async () => {} } },
        __warnings: warnings,
        __infos: infos,
        __setWarningChoice: (fn) => {
            nextWarningChoice = fn;
        },
        __setInfoChoice: (fn) => {
            nextInfoChoice = fn;
        },
        __getGlobalTrust: () => globalVal,
        __buildBeforeFlash: false
    };
    return vscode;
}

function createMemoryStorage() {
    const map = new Map();
    return {
        get: (k, d) => (map.has(k) ? map.get(k) : d),
        update: async (k, v) => {
            if (v === undefined) map.delete(k);
            else map.set(k, v);
        }
    };
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-dep-ctrl-"));
    try {
        await scenario("trustStore enforces Global-only scope and supports UID binding + revocation", async () => {
            const stldrBuf = buildStldrFixture({ name: "S25FL128", base: 0x90000000, size: 0x01000000 });
            const sha = crypto.createHash("sha256").update(stldrBuf).digest("hex");
            const info = {
                name: "S25FL128",
                base: 0x90000000,
                size: 0x01000000,
                pageSize: 256,
                sectors: [{ count: 4096, size: 4096 }]
            };
            const vscode = createFakeVscode(tmp, {
                workspaceTrust: [{ sha256: sha, base: info.base, size: info.size }]
            });
            // Workspace-scoped entry MUST be ignored.
            assert.strictEqual(findTrustMatch(vscode, info, sha).trusted, false);

            // One-click prompt with UID binding stores to Global.
            vscode.__setWarningChoice((buttons) => buttons[1]); // "Trust & Bind Chip UID"
            const saved = await promptToTrustLoader(vscode, (k, p) => `${k}:${JSON.stringify(p || {})}`, {
                file: "s25fl.stldr",
                sha256: sha,
                info,
                chipUid: "33002D00 08513932 38343036"
            });
            assert.ok(saved);
            assert.strictEqual(saved.uid, "33002D000851393238343036");
            assert.strictEqual(findTrustMatch(vscode, info, sha, "33002D000851393238343036").trusted, true);
            assert.strictEqual(findTrustMatch(vscode, info, sha, "112233445566778899AABBCC").trusted, false);

            // Revoke removes entry.
            assert.strictEqual(await revokeTrustedLoader(vscode, sha), true);
            assert.strictEqual(findTrustMatch(vscode, info, sha).trusted, false);

            // Save without UID matches any chip.
            await saveTrustEntry(vscode, { name: info.name, sha256: sha, base: info.base, size: info.size });
            assert.strictEqual(findTrustMatch(vscode, info, sha).trusted, true);
        });

        scenario("Wizard infers bootloader size from App ranges and serializes clean profile", () => {
            assert.strictEqual(suggestBootSizeFromApp([[0x08010000, 0x08020000]]), 0x10000);
            assert.strictEqual(suggestBootSizeFromApp([[0x08020000, 0x08040000]]), 0x20000);
            assert.strictEqual(suggestBootSizeFromApp([]), 0x10000);

            const serialized = serializeProfile({
                id: "internal-app",
                name: "Internal",
                mode: "internal",
                bootloader: { address: 0x08000000, size: 0x10000 },
                application: { file: "app.elf" },
                debug: { strategy: "deployThenReset" }
            });
            assert.strictEqual(serialized.id, "internal-app");
            assert.strictEqual(serialized.bootloader.address, "0x08000000");
            assert.strictEqual(serialized.bootloader.size, "0x00010000");
            const original = normalizeProfile({
                id: "custom",
                bootloader: {
                    file: "boot.img",
                    format: "bin",
                    address: 0x08000000,
                    size: 0x10000,
                    sha256: "b".repeat(64)
                },
                application: { file: "app.axf", format: "elf" },
                extraImages: [{ file: "extra.data", format: "hex" }]
            });
            assert.deepStrictEqual(normalizeProfile(serializeProfile(original)), original);
        });

        await scenario("Pending deployment and deleted profiles never fall back to another download", async () => {
            const ws = path.join(tmp, "ws-pending");
            fs.mkdirSync(ws);
            const file = path.join(ws, "emberprobe.json");
            const vscode = createFakeVscode(ws);
            const folder = vscode.workspace.workspaceFolders[0];
            const host = {
                _context: { workspaceState: createMemoryStorage() },
                _t: (key) => key,
                _commandContext: () => ({ folder })
            };
            const facet = { prepareDeploymentIdentity: () => ({}) };
            const controller = new DeploymentController(host, { vscode });
            try {
                assert.strictEqual(await controller.preflightForFlash(facet), null);
                assert.strictEqual((await controller.setEnabled(true)).enabled, true);
                await assert.rejects(controller.preflightForFlash(facet), { i18nKey: "deployment.profileRequired" });
                await controller.setEnabled(false);
                assert.strictEqual(await controller.preflightForFlash(facet), null);
                const profiles = ["one", "two"].map((id) => ({ id, name: "App", application: { file: "app.elf" } }));
                const save = (items) => fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, profiles: items }));
                save(profiles);
                assert.strictEqual((await controller.setEnabled(true)).activeProfileId, "one");
                const pending = await controller.selectMode("external");
                assert.strictEqual(pending.enabled, true);
                assert.strictEqual(pending.activeProfileId, "");
                assert.strictEqual(pending.activeMode, "external");
                const restored = new DeploymentController(host, { vscode });
                try {
                    assert.strictEqual((await restored.getState()).enabled, true);
                    await assert.rejects(restored.resolveDebugLaunch({}, folder), {
                        i18nKey: "deployment.profileRequired"
                    });
                    await assert.rejects(restored.preflightForFlash(facet), { i18nKey: "deployment.profileRequired" });
                } finally {
                    restored.dispose();
                }
                await controller.selectMode("internal");
                const before = await controller.preflightForFlash(facet);
                await controller.setActiveProfile("two");
                await assert.rejects(controller.prepareFlashDeployment(before, facet), {
                    i18nKey: "deployment.changed"
                });
                save([profiles[0]]);
                const stale = await controller.getState();
                assert.strictEqual(stale.activeProfileId, "");
                assert.strictEqual(stale.error, "deployment.profileMissing");
                await assert.rejects(controller.preflightForFlash(facet), { i18nKey: "deployment.profileMissing" });
                await assert.rejects(controller.resolveDebugLaunch({}, folder), {
                    i18nKey: "deployment.profileMissing"
                });
                await controller.setActiveProfile("one");
                assert.strictEqual((await controller.preflightForFlash(facet)).profileId, "one");
                fs.unlinkSync(file);
                await assert.rejects(controller.preflightForFlash(facet), { i18nKey: "deployment.profileMissing" });
                await controller.setEnabled(false);
                assert.strictEqual(await controller.preflightForFlash(facet), null);
            } finally {
                controller.dispose();
            }
        });

        await scenario(
            "Rebuilding the active application refreshes the overlap card without a config edit",
            async () => {
                const ws = path.join(tmp, "ws-rebuild");
                fs.mkdirSync(ws);
                const file = path.join(ws, "app.elf");
                const profile = {
                    id: "rtt",
                    bootloader: { address: 0x08000000, size: 0x10000 },
                    application: { file: "app.elf" }
                };
                fs.writeFileSync(
                    path.join(ws, "emberprobe.json"),
                    JSON.stringify({ schemaVersion: 1, profiles: [profile] })
                );
                writeLoadableElf(file, [{ address: 0x08000000, data: Buffer.alloc(16) }]);
                const vscode = createFakeVscode(ws);
                let changed;
                let disposed = false;
                vscode.workspace.createFileSystemWatcher = (pattern) =>
                    typeof pattern === "string"
                        ? {}
                        : {
                              onDidCreate: (handler) => {
                                  changed = handler;
                              },
                              onDidChange: () => {},
                              onDidDelete: () => {},
                              dispose: () => {
                                  disposed = true;
                              }
                          };
                const messages = [];
                const host = {
                    _context: { workspaceState: createMemoryStorage() },
                    _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0] }),
                    _webviewView: { webview: { postMessage: (message) => messages.push(message) } }
                };
                const clock = new FakeClock();
                const controller = new DeploymentController(host, { vscode, clock });
                try {
                    await controller.refresh();
                    assert.strictEqual(messages[0].storageBars[1].bootOverlap, "0x08000000–0x0800000F");
                    changed(vscode.Uri.file(file + ".bak"));
                    assert.strictEqual(clock.tasks.size, 0);
                    writeLoadableElf(file, [{ address: 0x08010000, data: Buffer.alloc(16) }]);
                    changed(vscode.Uri.file(file));
                    changed(vscode.Uri.file(file));
                    assert.strictEqual(clock.tasks.size, 1);
                    await clock.advance(300);
                    await waitFor(() => messages.length === 2);
                    assert.strictEqual(messages[1].storageBars[1].bootOverlap, "");
                    changed(vscode.Uri.file(file));
                    await controller.setEnabled(false);
                    assert.strictEqual(clock.tasks.size, 0);
                    assert.ok(disposed);
                } finally {
                    controller.dispose();
                }
            }
        );

        await scenario("The implicit first profile stays pinned across edits", async () => {
            const ws = path.join(tmp, "ws-first");
            fs.mkdirSync(ws);
            const vscode = createFakeVscode(ws);
            const host = {
                _context: { workspaceState: createMemoryStorage() },
                _t: (k) => k,
                _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0] })
            };
            const controller = new DeploymentController(host, { vscode });
            try {
                for (const id of ["first", "other"]) {
                    fs.writeFileSync(
                        path.join(ws, "emberprobe.json"),
                        JSON.stringify({ schemaVersion: 1, profiles: [{ id, application: { file: "app.elf" } }] })
                    );
                    const state = await controller.getState();
                    assert.strictEqual(state.activeProfileId, id === "first" ? "first" : "");
                }
                await assert.rejects(controller.preflightForFlash({}), { i18nKey: "deployment.profileMissing" });
            } finally {
                controller.dispose();
            }
        });

        await scenario(
            "Agent deployment preview uses workspace profiles without changing selection or taking hardware",
            async () => {
                const ws = path.join(tmp, "preview");
                fs.mkdirSync(ws);
                const vscode = createFakeVscode(ws);
                const profile = {
                    id: "app",
                    bootloader: { address: 0x08000000, size: 0x10000, file: "boot.bin" },
                    application: { file: "app.bin", address: 0x08010000 }
                };
                fs.writeFileSync(
                    path.join(ws, "emberprobe.json"),
                    JSON.stringify({ schemaVersion: 1, profiles: [profile, { ...profile, id: "alt" }] })
                );
                fs.writeFileSync(path.join(ws, "boot.bin"), Buffer.alloc(8));
                fs.writeFileSync(path.join(ws, "app.bin"), Buffer.alloc(20));
                const host = {
                    _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0] }),
                    _context: { workspaceState: { get: () => undefined, update: () => assert.fail("read only") } }
                };
                const controller = new DeploymentController(host, { vscode });
                const route = require("../src/services/agentRoutes").createAgentRoutes({
                    ...host,
                    _deploymentController: controller
                })["deployment.plan"];
                try {
                    const folder = vscode.workspace.workspaceFolders[0];
                    assert.deepStrictEqual(await controller.runtimeCheck(folder, null, "attach"), {});
                    assert.strictEqual(await controller.runtimeCheck(folder, null, "launch"), null);
                    const app = await route({});
                    assert.strictEqual(app.profile, "app");
                    assert.deepStrictEqual(app.protectedBoot, [0x08000000, 0x08010000]);
                    assert.strictEqual(app.totalBytes, 20);
                    assert.match(app.images[0].sha256, /^[a-f0-9]{64}$/);
                    const full = await route({ profile: "alt", scope: "all" });
                    assert.strictEqual(full.totalBytes, 28);
                    assert.strictEqual(full.includeBootloader, true);
                    assert.strictEqual(full.protectedBoot, null);
                    assert.ok(!JSON.stringify(full).includes(ws));
                    assert.strictEqual((await route()).includeBootloader, false);
                    for (const bad of [null, { profile: "../bad" }, { scope: "bad" }, { root: "/tmp" }])
                        await assert.rejects(route(bad), { i18nKey: "deployment.invalid" });
                    await assert.rejects(route({ profile: "missing" }), { i18nKey: "deployment.profileMissing" });
                    vscode.workspace.isTrusted = false;
                    await assert.rejects(route({}), { i18nKey: "deployment.trust" });
                } finally {
                    controller.dispose();
                }
            }
        );

        await scenario("External loader selection separates discovery, import and execution trust", async () => {
            const ws = path.join(tmp, "ws-import");
            fs.mkdirSync(ws);
            const vscode = createFakeVscode(ws);
            const folder = vscode.workspace.workspaceFolders[0];
            const host = { _commandContext: () => ({ folder }), _t: (k) => k };
            const loader = buildStldrFixture({ name: "W25Q128" });
            const outside = path.join(tmp, "Board.STLDR");
            const app = path.join(ws, "app.elf");
            writeLoadableElf(app, [{ address: 0x90000000, data: Buffer.alloc(16) }]);
            let installed = [];
            const wizard = loadModule("src/deployment/wizard.js", {
                "fs/promises": { ...fs.promises, opendir: async () => installed }
            });
            let local = [];
            vscode.workspace.findFiles = async ({ pattern }, exclude, limit) =>
                pattern.includes("stldr") ? local : Array.from({ length: limit }, () => vscode.Uri.file(app));
            const run = () => wizard.runDeploymentWizard(host, vscode, { initialMode: "external" });
            vscode.window.showOpenDialog = async () => undefined;
            assert.strictEqual(await run(), null);
            vscode.window.showOpenDialog = async () => [{ scheme: "https", fsPath: outside }];
            await assert.rejects(run(), { i18nKey: "deployment.path" });
            vscode.window.showOpenDialog = async () => [vscode.Uri.file(outside)];
            fs.writeFileSync(outside, "invalid");
            await assert.rejects(run(), { i18nKey: "deployment.loaderFormat" });
            fs.writeFileSync(outside, loader);
            vscode.window.showQuickPick = async (items) => items[0];
            writeLoadableElf(app, [{ address: 0x90fffff8, data: Buffer.alloc(16) }]);
            await assert.rejects(run(), { i18nKey: "deployment.outsideExternal" });
            assert.ok(!fs.existsSync(path.join(ws, ".vscode")));
            writeLoadableElf(app, [{ address: 0x90fffff0, data: Buffer.alloc(16) }]);
            assert.strictEqual(await run(), null);
            assert.ok(!fs.existsSync(path.join(ws, ".vscode")));
            vscode.__setInfoChoice((buttons) => buttons[0]);
            const result = await run();
            const { file, sha256 } = result.profile.externalLoader;
            assert.match(file, /^\.vscode\/emberprobe\/loaders\/Board-[a-f0-9]{12}\.stldr$/);
            assert.strictEqual(sha256, crypto.createHash("sha256").update(loader).digest("hex"));
            assert.deepStrictEqual(fs.readFileSync(path.join(ws, file)), loader);
            assert.deepStrictEqual(vscode.__getGlobalTrust(), []);
            assert.strictEqual((await run()).profile.externalLoader.file, file);
            fs.writeFileSync(path.join(ws, file), "conflict");
            await assert.rejects(run(), { i18nKey: "deployment.loaderHash" });
            assert.strictEqual(fs.readFileSync(path.join(ws, file), "utf8"), "conflict");
            const inside = path.join(ws, "in.stldr");
            fs.writeFileSync(inside, loader);
            local = [vscode.Uri.file(inside)];
            const discovered = await wizard.discoverWorkspaceArtifacts(folder, vscode);
            assert.strictEqual(discovered.images.length, 128);
            assert.deepStrictEqual(discovered.loaders, ["in.stldr"]);
            vscode.window.showQuickPick = async (items, options) => {
                if (options.title === "deployment.wizardPickLoader") {
                    assert.ok(items.some((item) => item.label === "deployment.browseLoader"));
                    return items.find((item) => item.relative === "in.stldr");
                }
                return items[0];
            };
            assert.strictEqual((await run()).profile.externalLoader.file, "in.stldr");
            installed = ["board.stldr", "notes.txt"].map((name) => ({ name, isFile: () => true }));
            let prompted = false;
            vscode.window.showQuickPick = async (items) => {
                prompted = true;
                assert.ok(
                    items.some((item) => item.description === "STM32CubeProgrammer" && item.label === "board.stldr")
                );
                assert.ok(!items.some((item) => item.label === "notes.txt"));
                return items.find((item) => item.label === "deployment.browseLoader");
            };
            vscode.window.showOpenDialog = async () => undefined;
            assert.strictEqual(await run(), null);
            assert.ok(prompted);
        });

        await scenario(
            "Wizard rejects invalid partitions before writing and keeps simultaneous updates available",
            async () => {
                const ws = path.join(tmp, "ws-partitions");
                fs.mkdirSync(ws);
                const vscode = createFakeVscode(ws);
                const folder = vscode.workspace.workspaceFolders[0];
                const host = {
                    _commandContext: () => ({ folder }),
                    _t: (key) => key,
                    _configurationStore: { snapshot: () => ({ probeRsChip: "STM32H750VB" }) }
                };
                const app = path.join(ws, "app.elf");
                const boot = path.join(ws, "boot.bin");
                const files = [vscode.Uri.file(app)];
                vscode.workspace.findFiles = async ({ pattern }) => (pattern.includes("stldr") ? [] : files);
                let size = 65536;
                vscode.window.showQuickPick = async (items, options) => {
                    if (options.title === "deployment.wizardBootSize") return items.find((item) => item.bytes === size);
                    if (options.title === "deployment.wizardPickBoot") return items[1];
                    return items[0];
                };
                const run = () => runDeploymentWizard(host, vscode, { initialMode: "internal" });
                fs.writeFileSync(app, "not an elf");
                await assert.rejects(run(), { i18nKey: "deployment.parse" });
                writeLoadableElf(app, [{ address: 0x08000000, data: Buffer.alloc(32) }]);
                await assert.rejects(run(), {
                    i18nKey: "deployment.bootProtected",
                    i18nParams: { item: "0x08000000–0x0800001F" }
                });
                size = 262144;
                await assert.rejects(run(), { i18nKey: "deployment.bootOutsideFlash" });
                size = 65536;
                writeLoadableElf(app, [{ address: 0x08010000, data: Buffer.alloc(32) }]);
                await assert.rejects(run(), { i18nKey: "deployment.singleSector" });
                assert.ok(!fs.existsSync(path.join(ws, ".vscode")));
                fs.writeFileSync(boot, Buffer.alloc(64));
                files.push(vscode.Uri.file(boot));
                assert.strictEqual((await run()).profile.bootloader.file, "boot.bin");
            }
        );

        await scenario("Adding a wizard profile preserves custom formats and pinned bootloader digests", async () => {
            const ws = path.join(tmp, "ws-wizard");
            fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
            const configFile = path.join(ws, ".vscode", "emberprobe.json");
            const original = {
                id: "existing",
                bootloader: {
                    file: "boot.img",
                    format: "bin",
                    address: "0x08000000",
                    size: 65536,
                    sha256: "a".repeat(64)
                },
                application: { file: "firmware.axf", format: "elf" }
            };
            fs.writeFileSync(
                configFile,
                JSON.stringify({ $schema: "./profile.schema.json", schemaVersion: 1, profiles: [original] })
            );
            const file = path.join(ws, "app.elf");
            writeLoadableElf(file, [{ address: 0x08010000, data: Buffer.alloc(32) }]);
            const vscode = createFakeVscode(ws);
            vscode.workspace.findFiles = async ({ pattern }) => (pattern.includes("stldr") ? [] : [{ fsPath: file }]);
            vscode.window.showQuickPick = async (items) => items[0];
            const host = {
                _t: (key) => key,
                _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0] })
            };
            await runDeploymentWizard(host, vscode, { initialMode: "internal" });
            const result = JSON.parse(fs.readFileSync(configFile, "utf8"));
            assert.strictEqual(result.profiles.length, 2);
            assert.strictEqual(result.$schema, "./profile.schema.json");
            assert.deepStrictEqual(result.profiles[0], original);
        });

        await scenario(
            "DeploymentController tiered confirmation, session auto-approve, and ephemeral includeBootloader",
            async () => {
                const ws = path.join(tmp, "ws-ctrl");
                fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
                fs.mkdirSync(path.join(ws, "build"), { recursive: true });
                writeLoadableElf(path.join(ws, "build", "boot.elf"), [
                    { address: 0x08000000, data: Buffer.from([1, 2, 3, 4]) }
                ]);
                writeLoadableElf(path.join(ws, "build", "app.elf"), [
                    { address: 0x08010000, data: Buffer.from([5, 6, 7, 8]) }
                ]);
                fs.writeFileSync(
                    path.join(ws, ".vscode", "emberprobe.json"),
                    JSON.stringify({
                        schemaVersion: 1,
                        profiles: [
                            {
                                id: "dual",
                                name: "Dual Partition",
                                mode: "internal",
                                bootloader: { file: "build/boot.elf", address: "0x08000000", size: "0x10000" },
                                application: { file: "build/app.elf" }
                            }
                        ]
                    })
                );

                const vscode = createFakeVscode(ws);
                const storage = createMemoryStorage();
                const host = {
                    _context: { workspaceState: storage },
                    _t: (k) => k,
                    _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0], cwd: ws }),
                    _webviewView: { webview: { postMessage: () => {} } }
                };
                const controller = new DeploymentController(host, { vscode });
                const facet = {
                    supportsExternalDeployment: true,
                    prepareDeploymentIdentity: async () => ({
                        target: "stm32f4x",
                        script: "stm32f4x.cfg",
                        probe: "stlink.cfg",
                        probeSerial: "SER1"
                    })
                };

                try {
                    // First app-only download prompts modal; choosing "approveSessionBtn" approves session.
                    vscode.__setWarningChoice((buttons) => buttons[1]);
                    const pre1 = await controller.preflightForFlash(facet);
                    const dep1 = await controller.prepareFlashDeployment(pre1, facet);
                    assert.ok(dep1);
                    assert.strictEqual(vscode.__warnings.length, 1);

                    await dep1.onSuccess();
                    // Second app-only download skips modal completely!
                    const pre2 = await controller.preflightForFlash(facet);
                    const dep2 = await controller.prepareFlashDeployment(pre2, facet);
                    assert.ok(dep2);
                    assert.strictEqual(vscode.__warnings.length, 1);

                    // Enabling includeBootloader MUST force modal confirmation (only 1 confirm button, no session auto-approve)
                    // and reset back to false after onSuccess().
                    await controller.setIncludeBootloader(true);
                    vscode.__setWarningChoice((buttons) => {
                        assert.strictEqual(
                            buttons.length,
                            1,
                            "Bootloader overwrite must not offer session auto-approve"
                        );
                        return buttons[0];
                    });
                    const pre3 = await controller.preflightForFlash(facet);
                    const dep3 = await controller.prepareFlashDeployment(pre3, facet);
                    assert.ok(dep3);
                    assert.strictEqual(vscode.__warnings.length, 2);
                    assert.strictEqual(controller._includeBootloader, true);
                    await dep3.onSuccess();
                    assert.strictEqual(controller._includeBootloader, false);
                    const rewrite = (address, value) =>
                        writeLoadableElf(path.join(ws, "build", "app.elf"), [
                            { address, data: Buffer.alloc(4, value) }
                        ]);
                    rewrite(0x08060000, 1);
                    vscode.__setWarningChoice((buttons) => {
                        rewrite(0x08060000, 2);
                        return buttons[1];
                    });
                    await assert.rejects(controller.prepareFlashDeployment(pre1, facet), {
                        i18nKey: "deployment.changed"
                    });
                    rewrite(0x08060000, 1);
                    vscode.__setWarningChoice((buttons) => buttons[1]);
                    const moved = await controller.prepareFlashDeployment(pre1, facet);
                    assert.strictEqual(vscode.__warnings.length, 4);
                    await moved.onSuccess();
                    rewrite(0x08060000, 2);
                    await controller.prepareFlashDeployment(pre1, facet);
                    assert.strictEqual(vscode.__warnings.length, 5);
                    vscode.__setWarningChoice((buttons) => {
                        facet.prepareDeploymentIdentity = async () => ({ probeSerial: "SER2" });
                        return buttons[1];
                    });
                    await assert.rejects(controller.prepareFlashDeployment(pre1, facet), {
                        i18nKey: "deployment.changed"
                    });
                } finally {
                    controller.dispose();
                }
            }
        );

        await scenario(
            "DeploymentController master switch, internal/external mode slider, and storageBars state",
            async () => {
                const ws = path.join(tmp, "ws-toggle");
                fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
                fs.mkdirSync(path.join(ws, "build"), { recursive: true });
                const stldrBuf = buildStldrFixture({ name: "MX25L256_OSPI", base: 0x70000000, size: 32 * 1024 * 1024 });
                const stldrSha = crypto.createHash("sha256").update(stldrBuf).digest("hex");
                fs.writeFileSync(path.join(ws, "mx25.stldr"), stldrBuf);
                writeLoadableElf(path.join(ws, "build", "boot.elf"), [
                    { address: 0x08000000, data: Buffer.alloc(16384, 1) }
                ]);
                writeLoadableElf(path.join(ws, "build", "int_app.elf"), [
                    { address: 0x08010000, data: Buffer.alloc(65536, 2) }
                ]);
                writeLoadableElf(path.join(ws, "build", "ext_app.elf"), [
                    { address: 0x70000000, data: Buffer.alloc(262144, 3) }
                ]);
                fs.writeFileSync(
                    path.join(ws, ".vscode", "emberprobe.json"),
                    JSON.stringify({
                        schemaVersion: 1,
                        profiles: [
                            {
                                id: "int-1",
                                name: "Internal Dual",
                                mode: "internal",
                                bootloader: { file: "build/boot.elf", address: "0x08000000", size: "0x10000" },
                                application: { file: "build/int_app.elf" },
                                extraImages: [{ file: "build/extra.bin", address: "0x08030000" }]
                            },
                            {
                                id: "ext-1",
                                name: "MX25L256 OSPI",
                                mode: "external",
                                externalLoader: { file: "mx25.stldr", sha256: stldrSha },
                                bootloader: { file: "build/boot.elf", address: "0x08000000", size: "0x10000" },
                                application: { file: "build/ext_app.elf" }
                            }
                        ]
                    })
                );

                const vscode = createFakeVscode(ws);
                const storage = createMemoryStorage();
                const host = {
                    _context: { workspaceState: storage },
                    _t: (k) => k,
                    _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0], cwd: ws }),
                    _webviewView: { webview: { postMessage: () => {} } },
                    _memoryAnalysisController: {
                        lastRegions: [{ name: "FLASH", start: 0x08000000, size: 0x80000 }]
                    }
                };
                const controller = new DeploymentController(host, { vscode });
                try {
                    // Default picks first profile (internal) and computes storageBars from ELF + linker regions.
                    const init = await controller.getState();
                    assert.strictEqual(init.activeProfileId, "int-1");
                    assert.strictEqual(init.profiles[0].extraImageCount, 1);
                    assert.strictEqual(init.activeMode, "internal");
                    assert.strictEqual(init.storageBars.length, 2);
                    assert.strictEqual(init.storageBars[0].percent, 25);
                    assert.strictEqual(init.storageBars[1].capacityBytes, 0x80000 - 0x10000);

                    // Mode slider switches cleanly to external profile and computes .stldr Flash occupancy.
                    const ext = await controller.selectMode("external");
                    assert.strictEqual(ext.activeProfileId, "ext-1");
                    assert.strictEqual(ext.activeMode, "external");
                    assert.strictEqual(ext.storageBars.length, 2);
                    assert.strictEqual(ext.storageBars[1].id, "externalFlash");
                    assert.strictEqual(ext.storageBars[1].addressRange, "0x70000000–0x71FFFFFF");
                    assert.strictEqual(ext.storageBars[1].capacityText, "32 MiB");

                    const selected = { probe: "stlink.cfg", probeSerial: "A", deviceId: "device" };
                    host._chipInfoService = {
                        info: { uid: "0x33002D000851393238343036" },
                        infoConnection: {
                            ...selected,
                            target: "stm32h7x.cfg",
                            selectionIdentity: { deviceId: "device" }
                        }
                    };
                    host._probeConnectionService = {
                        getConfig: () => ({ mcu: "stm32h7x.cfg", debugger: "stlink.cfg" }),
                        getSuccessfulConnection: () => selected
                    };
                    vscode.__setWarningChoice((buttons) => buttons[1]);
                    const bound = await controller.trustActiveLoader();
                    assert.strictEqual(bound.uid, "33002D000851393238343036");
                    selected.probeSerial = "B";
                    assert.strictEqual(controller._knownChipUid(), "");
                    await controller.trustActiveLoader();
                    assert.strictEqual(vscode.__warnings.at(-1).buttons.length, 1);

                    // Master switch OFF returns to Single-ELF with empty storageBars; ON restores last external profile!
                    const off = await controller.setEnabled(false);
                    assert.strictEqual(off.activeProfileId, "");
                    assert.strictEqual(off.storageBars.length, 0);

                    const backOn = await controller.setEnabled(true);
                    assert.strictEqual(backOn.activeProfileId, "ext-1");
                    assert.strictEqual(backOn.activeMode, "external");

                    // Real BackendRouter capability gating: probe-rs allows internal flashDeployment, blocks externalFlash.
                    const { BackendRouter } = require("../src/backends/router");
                    const { createDefaultBackendRegistry } = require("../src/backends");
                    const backendCfg = { backend: "probe-rs", probeRsChip: "STM32F407VGTx" };
                    const routerVscode = {
                        ...vscode,
                        workspace: {
                            ...vscode.workspace,
                            getConfiguration: () => ({
                                get: (k, f) => (Object.hasOwn(backendCfg, k) ? backendCfg[k] : f),
                                inspect: () => ({})
                            })
                        }
                    };
                    const registry = createDefaultBackendRegistry(host, { vscode: routerVscode });
                    host._backendRouter = new BackendRouter({
                        registry,
                        getConfig: () => routerVscode.workspace.getConfiguration("emberprobe")
                    });
                    const prFlashFacet = host._backendRouter.requireOperation("flash").facet;
                    await assert.rejects(
                        () => controller.preflightForFlash(prFlashFacet),
                        (err) => err.code === "BACKEND_UNSUPPORTED" && err.i18nKey === "deployment.externalBackend"
                    );
                    await controller.selectMode("internal");
                    const prInternal = await controller.preflightForFlash(prFlashFacet);
                    assert.strictEqual(prInternal.profileId, "int-1");

                    // Near-DAP rejects internal flashDeployment via SPI capability check.
                    backendCfg.backend = "near-dap";
                    await assert.rejects(
                        () => controller.preflightForFlash(host._backendRouter.resolveFacet("flash").facet),
                        (err) => err.code === "BACKEND_UNSUPPORTED"
                    );
                } finally {
                    controller.dispose();
                }
            }
        );

        await scenario(
            "flashCommand runs deployment preflight BEFORE CMake build and yields RTT/LiveWatch cleanly",
            async () => {
                const ws = path.join(tmp, "ws-flashcmd");
                fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
                const stldrBuf = buildStldrFixture({ name: "UNTRUSTED", base: 0x90000000, size: 0x100000 });
                const stldrSha = crypto.createHash("sha256").update(stldrBuf).digest("hex");
                fs.writeFileSync(path.join(ws, "ext.stldr"), stldrBuf);
                writeLoadableElf(path.join(ws, "app.elf"), [{ address: 0x90000000, data: Buffer.from([1, 2, 3, 4]) }]);
                fs.writeFileSync(
                    path.join(ws, ".vscode", "emberprobe.json"),
                    JSON.stringify({
                        schemaVersion: 1,
                        profiles: [
                            {
                                id: "ext",
                                name: "Ext",
                                mode: "external",
                                externalLoader: { file: "ext.stldr", sha256: stldrSha },
                                application: { file: "app.elf" }
                            }
                        ]
                    })
                );

                const vscode = createFakeVscode(ws);
                vscode.__buildBeforeFlash = true;
                // User cancels the one-click trust prompt -> preflight returns cancelled BEFORE build runs!
                vscode.__setWarningChoice(() => undefined);
                let buildInvoked = false;
                vscode.commands = {
                    getCommands: async () => ["cmake.build"],
                    executeCommand: async () => {
                        buildInvoked = true;
                    }
                };
                vscode.workspace.saveAll = async () => true;

                const storage = createMemoryStorage();
                const host = {
                    _context: { workspaceState: storage },
                    _t: (k) => k,
                    _commandContext: () => ({ folder: vscode.workspace.workspaceFolders[0], cwd: ws }),
                    _notices: {
                        notify() {},
                        clear() {},
                        get() {
                            return null;
                        }
                    },
                    _probeCoordinator: new ProbeCoordinator(),
                    _debugBridge: { hasAnySession: false },
                    debugLaunch: { starting: false, liveSession: () => null },
                    _agentOps: { readRunning: false },
                    _sampling: { starting: false, intent: false, running: false, session: null },
                    _backendRouter: {
                        requireOperation: () => ({
                            backend: { id: "openocd" },
                            facet: { supportsExternalDeployment: true, prepareDeploymentIdentity: async () => ({}) }
                        }),
                        assertOperationCurrent() {}
                    }
                };
                host._deploymentController = new DeploymentController(host, { vscode });
                try {
                    const res = await runDownload(host, vscode);
                    assert.strictEqual(res, null);
                    assert.strictEqual(
                        buildInvoked,
                        false,
                        "Pre-flash CMake build must NOT run when deployment preflight cancels"
                    );
                } finally {
                    host._deploymentController.dispose();
                }
            }
        );

        await scenario(
            "Debug configuration validates postDownloadReset/entryBreakpointType and DebugLaunch keeps configIncomplete order + handles all 3 strategies",
            async () => {
                const ws = path.join(tmp, "ws-dbg");
                fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
                const ramElf = path.join(ws, "ram.elf");
                const payload = Buffer.alloc(32, 0x11);
                payload.writeUInt32LE(0x24001000, 0);
                payload.writeUInt32LE(0x24000011, 4);
                const valid = { address: 0x24000000, data: payload };
                writeLoadableElf(ramElf, [valid]);

                const validCfg = validateDebugConfiguration(
                    { request: "launch", postDownloadReset: false, entryBreakpointType: "hardware" },
                    { uri: { fsPath: ws } }
                );
                assert.strictEqual(validCfg.postDownloadReset, false);
                assert.strictEqual(validCfg.entryBreakpointType, "hardware");
                assert.throws(() =>
                    validateDebugConfiguration({ request: "launch", postDownloadReset: "yes" }, { uri: { fsPath: ws } })
                );
                assert.throws(() =>
                    validateDebugConfiguration(
                        { request: "launch", entryBreakpointType: "invalid" },
                        { uri: { fsPath: ws } }
                    )
                );

                // Regression check for PR #81 CI failure: missing workspace + missing config MUST warn msg.configIncomplete!
                const notices = [];
                const noWsVscode = createFakeVscode(null);
                const noWsHost = {
                    _context: { workspaceState: createMemoryStorage() },
                    _t: (k) => k,
                    _commandContext: () => ({ folder: undefined, cwd: undefined }),
                    _notices: { notify: (_a, _id, n) => notices.push(n) },
                    _postProbeOperationStatus() {},
                    _agentOps: { readRunning: false },
                    _probeCoordinator: new ProbeCoordinator(),
                    _probeConnectionService: { resolveProbe: async () => "" },
                    _backendRouter: {
                        requireOperation: () => ({ backend: { id: "openocd" }, facet: { usesOpenOcd: true } }),
                        assertOperationCurrent() {}
                    }
                };
                const dlNoWs = new DebugLaunch(noWsHost, {
                    vscode: noWsVscode,
                    ensureDebugTools: async () => ({ gdbPath: "gdb" }),
                    findWarmupDebugTools: async () => null,
                    openocdScripts: { resolveOpenOcdLaunch: () => ({}) },
                    OpenOcdDebugController: class {},
                    allocateDebugPorts: async () => []
                });
                assert.strictEqual(await dlNoWs.start(), false);
                assert.strictEqual(notices.at(-1).key, "msg.configIncomplete");

                // ramDirectLoad strategy injects postDownloadReset: false, entryBreakpointType: "hardware", and VTOR/$sp/$pc hooks!
                fs.writeFileSync(
                    path.join(ws, ".vscode", "emberprobe.json"),
                    JSON.stringify({
                        schemaVersion: 1,
                        profiles: [
                            {
                                id: "ram-profile",
                                name: "RAM App",
                                mode: "internal",
                                application: { file: "ram.elf" },
                                debug: { strategy: "ramDirectLoad" }
                            }
                        ]
                    })
                );
                const ramVscode = createFakeVscode(ws);
                const ramStorage = createMemoryStorage();
                await ramStorage.update("mcu.debugger", "stlink.cfg");
                await ramStorage.update("mcu.mcuCore", "stm32h7x.cfg");
                const ramHost = {
                    _context: { workspaceState: ramStorage },
                    _t: (k) => k,
                    _commandContext: () => ({ folder: ramVscode.workspace.workspaceFolders[0], cwd: ws }),
                    _notices: { notify() {} },
                    _postProbeOperationStatus() {},
                    _agentOps: { readRunning: false },
                    _svdManager: { pathForDebug: async () => "" },
                    _resolveOpenOcdPath: async () => "openocd",
                    _probeCoordinator: new ProbeCoordinator(),
                    _backendRouter: {
                        requireOperation: () => ({
                            backend: { id: "openocd" },
                            facet: { usesOpenOcd: true, resolveLaunch: () => ({}) }
                        }),
                        assertOperationCurrent() {}
                    }
                };
                ramHost._deploymentController = new DeploymentController(ramHost, { vscode: ramVscode });
                const dlRam = new DebugLaunch(ramHost, {
                    vscode: ramVscode,
                    ensureDebugTools: async () => ({ gdbPath: "fake-gdb" }),
                    findWarmupDebugTools: async () => null,
                    openocdScripts: { resolveOpenOcdLaunch: () => ({}) },
                    OpenOcdDebugController: class {},
                    allocateDebugPorts: async () => []
                });
                dlRam.prepareProbe = async () => {};
                dlRam.startManagedServer = async () => ({ gdbTarget: "127.0.0.1:3333" });
                dlRam.armStartupWatchdog = () => new Promise(() => {});
                try {
                    const resolveRam = () =>
                        ramHost._deploymentController.resolveDebugLaunch({}, ramVscode.workspace.workspaceFolders[0]);
                    for (const segments of [
                        [{ address: 0x08000000, data: payload }],
                        [valid, { address: 0x08000000, data: payload }],
                        [{ address: 0x24000000, data: Buffer.alloc(32) }],
                        [{ address: 0, data: payload }]
                    ]) {
                        writeLoadableElf(ramElf, segments);
                        await assert.rejects(resolveRam(), { i18nKey: "deployment.ramImage" });
                    }
                    writeLoadableElf(ramElf, [valid]);
                    const resolved = await dlRam.start(undefined, { request: "launch" });
                    const commands = [];
                    const debugImages = new DebugImages({
                        config: resolved,
                        mi: { command: async (command) => commands.push(command) }
                    });
                    await debugImages.download();
                    assert.ok(commands.includes("-target-download"));
                    commands.length = 0;
                    writeLoadableElf(ramElf, [{ address: 0x08000000, data: payload }]);
                    await assert.rejects(debugImages.download(), { i18nKey: "deployment.changed" });
                    assert.deepStrictEqual(commands, []);
                    assert.strictEqual(resolved.postDownloadReset, false);
                    assert.strictEqual(resolved.entryBreakpointType, "hardware");
                    assert.deepStrictEqual(resolved.postLaunchCommands, [
                        "set *(uint32_t*)0xE000ED08 = 0x24000000",
                        "set $sp = *(uint32_t*)(0x24000000)",
                        "set $pc = *(uint32_t*)(0x24000000 + 4)"
                    ]);
                } finally {
                    ramHost._deploymentController.dispose();
                }
            }
        );

        await scenario(
            "FirmwareRecord.recordDeployment persists symbol SHA-256 + deployment digest and forgets when symbolless",
            async () => {
                const storage = createMemoryStorage();
                const record = new FirmwareRecord(storage);
                const symSha = "a".repeat(64);
                const digest = "b".repeat(64);
                await record.recordDeployment({
                    plan: {
                        profile: { id: "dual" },
                        digest,
                        symbols: { path: "/ws/app.elf", sha256: symSha },
                        images: [{ role: "application", sha256: "c".repeat(64) }]
                    },
                    connection: { target: "stm32f4x", probe: "stlink.cfg", probeSerial: "S1" }
                });
                const saved = record.saved();
                assert.strictEqual(saved.sha256, symSha);
                assert.strictEqual(saved.deployment.profileId, "dual");
                assert.strictEqual(saved.deployment.digest, digest);
                assert.strictEqual(record.check({ sha256: symSha }).status, "match");

                await record.recordDeployment({ plan: { profile: { id: "bin-only" }, digest, symbols: null } });
                assert.strictEqual(record.saved(), null);
            }
        );

        console.log("deployment-controller-debug tests passed");
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
