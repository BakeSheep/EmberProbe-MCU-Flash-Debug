"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const { assertFields, rejectsCode, throwsCode } = require("./helpers/assertions");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createFixture } = require("./helpers/service-fixture");

(async () => {
    const fixture = createFixture();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-outside-"));
    const { temp, elf, state, settings, store } = fixture;
    try {
        for (const key of [
            "backend",
            "samplingBackend",
            "probeRsChip",
            "probeRsNativePath",
            "probeRsTargetDescription",
            "trustedExternalFlash",
            "flash.buildBeforeFlash",
            "flash.make"
        ])
            await rejectsCode(store.update({ [key]: "untrusted" }), "CONFIG_KEY_FORBIDDEN");
        const { SETTING_SCHEMAS } = require("../src/workspaceSettings");
        assert.strictEqual(
            SETTING_SCHEMAS["flash.make"].properties.target.pattern,
            "^([A-Za-z0-9_./+][A-Za-z0-9_./+-]*)?$"
        );
        await scenario("Resolve the executable from User settings even when workspace settings also specify it", () => {
            const original = fixture.vscode.workspace.getConfiguration;
            const userPath = path.join(temp, "user-helper");
            const workspacePath = path.join(temp, "workspace-helper");
            let globalValue;
            fixture.vscode.workspace.getConfiguration = (...args) => ({
                ...original(...args),
                get: (key, fallback) => (key === "probeRsNativePath" ? workspacePath : fallback),
                inspect: () => ({ workspaceValue: workspacePath, globalValue })
            });
            try {
                assert.equal(store.snapshot().probeRsNativePath, "");
                globalValue = userPath;
                assert.equal(store.snapshot().probeRsNativePath, userPath);
            } finally {
                fixture.vscode.workspace.getConfiguration = original;
            }
        });
        const snapshot = await store.update({
            elf: "firmware.elf",
            debugger: "cmsis-dap.cfg",
            mcu: "stm32f4x.cfg",
            sampleFrequencyHz: 20
        });
        assert.ok(snapshot.elf.endsWith("/firmware.elf"));
        assertFields(snapshot, { debugger: "cmsis-dap.cfg", sampleFrequencyHz: 20 });
        assert.strictEqual(settings.get("sampleFrequencyHz"), 20);
        assert.strictEqual(fixture.changed, 1);
        const ioc = path.join(temp, "project space.ioc");
        fs.writeFileSync(ioc, "ProjectManager.FirmwarePackage=STM32Cube FW_H7 V1.13.0\n");
        const selected = await store.update({ iocPath: "project space.ioc" });
        // The store expands Windows 8.3 short names through fs/promises realpath (native binding), so the expectation
        // must use the same implementation.
        assert.strictEqual(selected.iocPath, await fs.promises.realpath(ioc));
        assert.strictEqual(state.get("mcu.iocPath"), selected.iocPath);
        assert.strictEqual(fixture.changed, 2);
        settings.set("cubemxPath", "C:/ST/STM32CubeMX.exe");
        assert.strictEqual(store.snapshot().cubemxPath, "C:/ST/STM32CubeMX.exe");
        await rejectsCode(store.update({ iocPath: "", cubemxPath: "other.exe" }), "CONFIRMATION_DENIED");
        assert.strictEqual(store.snapshot().iocPath, selected.iocPath);
        await scenario("Preserve the machine CubeMX2 path if host approval is unavailable", async () => {
            settings.set("cubemx2Path", "D:/tools/stm32cubemx2-1.1.2.exe");
            assert.strictEqual(store.snapshot().cubemx2Path, "D:/tools/stm32cubemx2-1.1.2.exe");
            await rejectsCode(store.update({ iocPath: "", cubemx2Path: "other.exe" }), "CONFIRMATION_DENIED");
            assert.strictEqual(store.snapshot().iocPath, selected.iocPath);
        });
        for (const key of ["firmwarePackage", "firmwareVersion", "repository"])
            await rejectsCode(store.update({ [key]: "value" }), "UNSUPPORTED_CONFIG");
        // The deprecated maxSamples setting no longer takes effect, so the Agent Bridge cannot write it either.
        await rejectsCode(store.update({ maxSamples: 5000 }), "UNSUPPORTED_CONFIG");
        assert.ok(!("maxSamples" in store.snapshot()));
        await rejectsCode(store.update({ iocPath: "firmware.elf" }), "INVALID_FILE_TYPE");
        fs.writeFileSync(path.join(outside, "outside.ioc"), "fixture");
        await rejectsCode(store.update({ iocPath: path.join(outside, "outside.ioc") }), "PATH_OUTSIDE_WORKSPACE");
        assert.strictEqual((await store.update({ iocPath: "" })).iocPath, "");
        await scenario("Recheck probe ownership before applying a validated configuration transaction", async () => {
            const beforeChange = store.beforeChange;
            let checks = 0;
            store.beforeChange = () => {
                if (++checks === 2)
                    throw Object.assign(new Error("Probe session started"), { code: "PROBE_CONFIGURATION_BUSY" });
            };
            try {
                await rejectsCode(
                    store.update({ iocPath: "project space.ioc", debugger: "jlink.cfg" }),
                    "PROBE_CONFIGURATION_BUSY"
                );
                assert.strictEqual(store.snapshot().iocPath, "");
                assert.strictEqual(store.snapshot().debugger, "cmsis-dap.cfg");
            } finally {
                store.beforeChange = beforeChange;
            }
        });
        await scenario("Accept a workspace CubeMX2 path and reject other file types and external paths", async () => {
            const project2 = path.join(temp, "project space.IOC2");
            fs.writeFileSync(project2, '["Project Description"]\n');
            assert.strictEqual(
                (await store.update({ iocPath: "project space.IOC2" })).iocPath,
                await fs.promises.realpath(project2)
            );
            const external = path.join(outside, "outside.ioc2");
            fs.writeFileSync(external, "fixture");
            await rejectsCode(store.update({ iocPath: external }), "PATH_OUTSIDE_WORKSPACE");
            await rejectsCode(store.update({ iocPath: "firmware.elf" }), "INVALID_FILE_TYPE");
            await store.update({ iocPath: "" });
        });
        await rejectsCode(() => store.update({ sampleFrequencyHz: 0 }), "INVALID_CONFIG_VALUE");
        assert.strictEqual((await store.update({ sampleFrequencyHz: 30.5 })).sampleFrequencyHz, 30.5);
        await rejectsCode(store.update({ sampleFrequencyHz: 30.55 }), "INVALID_CONFIG_VALUE");
        await rejectsCode(store.update({ mcu: "stm32f4x.cfg", openocdPath: "openocd" }), "CONFIRMATION_DENIED");
        const hidden = path.join(temp, "..firmware.ELF");
        fs.writeFileSync(hidden, "fixture");
        const canonical = (file) => fs.realpathSync(file).replace(/\\/g, "/");
        assert.strictEqual(store.workspacePath("..firmware.ELF", ".elf"), canonical(hidden));
        assert.strictEqual(store.workspacePath("./firmware.elf", ".elf"), canonical(elf));
        fs.writeFileSync(path.join(outside, "outside.elf"), "fixture");
        fs.symlinkSync(outside, path.join(temp, "escape"), process.platform === "win32" ? "junction" : "dir");
        throwsCode(() => store.workspacePath("escape/outside.elf", ".elf"), "PATH_OUTSIDE_WORKSPACE");
        const inside = path.join(temp, "images");
        fs.mkdirSync(inside);
        fs.writeFileSync(path.join(inside, "firmware.elf"), "fixture");
        fs.symlinkSync(inside, path.join(temp, "alias"), process.platform === "win32" ? "junction" : "dir");
        assert.strictEqual(
            store.workspacePath("alias/firmware.elf", ".elf"),
            canonical(path.join(inside, "firmware.elf"))
        );
        assert.strictEqual(store.snapshot().transport, "auto");
        assert.strictEqual((await store.update({ transport: "swd" })).transport, "swd");
        await rejectsCode(store.update({ transport: "swd; shutdown" }), "OPENOCD_TRANSPORT_INVALID");
        assert.strictEqual(store.snapshot().transport, "swd");
        assert.strictEqual(store.snapshot().rtos, "");
        assert.strictEqual((await store.update({ rtos: "FreeRTOS" })).rtos, "FreeRTOS");
        await rejectsCode(store.update({ rtos: "FreeRTOs" }), "OPENOCD_RTOS_INVALID");
        assert.strictEqual(store.snapshot().rtos, "FreeRTOS", "A rejected update leaves the setting alone");
        assert.strictEqual((await store.update({ rtos: "" })).rtos, "", "An empty value turns RTOS awareness off");
        await scenario("Reject removed settings without applying a partial update", async () => {
            settings.set("probeSerial", "1234");
            settings.set("sampleIntervalMs", 50);
            assert.strictEqual(store.snapshot().probeSerial, "");
            assert.ok(!("sampleIntervalMs" in store.snapshot()));
            for (const key of [
                "probeSerial",
                "sampleIntervalMs",
                "maxSamples",
                "enablePrettyPrinting",
                "prettyPrinterPath"
            ]) {
                await rejectsCode(store.update({ debugger: "jlink.cfg", [key]: "obsolete" }), "UNSUPPORTED_CONFIG");
                assert.strictEqual(store.snapshot().debugger, "cmsis-dap.cfg");
            }
        });
    } finally {
        fixture.dispose();
        fs.rmSync(outside, { recursive: true, force: true });
    }

    await scenario("Skip equal normalized workspace state without invalidating the selection", async () => {
        const f = createFixture();
        try {
            const values = { elf: "firmware.elf", mcu: "same.cfg", debugger: "debug.cfg" };
            await f.store.update(values);
            f.store.beforeChange = () => assert.fail("unchanged connection");
            f.context.workspaceState.update = () => assert.fail("unchanged state");
            await f.store.update({ ...values, elf: f.elf });
            assert.equal(f.changed, 1);
        } finally {
            f.dispose();
        }
    });
    await scenario("Roll back failed configuration updates and serialize settings writes", async () => {
        const fixture = createFixture();
        const original = fixture.context.workspaceState.update;
        try {
            const { store, state, settings, context } = fixture;
            await rejectsCode(store.update({ debugger: "stlink.cfg", sampleFrequencyHz: 0 }), "INVALID_CONFIG_VALUE");
            assert.strictEqual(state.size, 0);
            context.workspaceState.update = async (key, value) => {
                if (key === "mcu" && value === "bad.cfg") throw Error("disk error");
                return original(key, value);
            };
            await assert.rejects(
                store.update({ debugger: "stlink.cfg", mcu: "bad.cfg" }),
                (error) => error.code === "CONFIG_UPDATE_FAILED" && error.details.rollbackErrors.length === 0
            );
            assert.strictEqual(state.get("debugger"), undefined);
            context.workspaceState.update = async (key, value) => {
                if (key === "mcu" || value === undefined) throw Error("disk error");
                return original(key, value);
            };
            await assert.rejects(
                store.update({ debugger: "stlink.cfg", mcu: "bad.cfg" }),
                (error) => error.details.rollbackErrors.length === 2 && error.details.actual.debugger === "stlink.cfg"
            );
            context.workspaceState.update = original;
            await Promise.all([store.update({ sampleFrequencyHz: 40 }), store.update({ sampleFrequencyHz: 20 })]);
            assert.strictEqual(settings.get("sampleFrequencyHz"), 20);
            assert.strictEqual(store.snapshot().cmsisDapQuirk, "auto");
            settings.set("cmsisDapQuirk", "enable");
            assert.strictEqual(store.snapshot().cmsisDapQuirk, "enable");
            await rejectsCode(store.update(null), "INVALID_CONFIG_VALUE");
        } finally {
            fixture.context.workspaceState.update = original;
            fixture.dispose();
        }
    });

    await scenario("Set the CMSIS-DAP mode through the workspace connection guard", async () => {
        const { loadProvider } = require("./helpers/load-provider");
        const { ProbeCoordinator } = require("../src/probeCoordinator");
        const { createDefaultBackendRegistry } = require("../src/backends");
        const { store, settings, vscode, dispose } = createFixture();
        const coordinator = new ProbeCoordinator();
        const host = {
            _connectedProbes: { assertDriverIdle() {} },
            _sampling: {},
            debugLaunch: {},
            _agentOps: {},
            _probeCoordinator: coordinator,
            _debugBridge: {}
        };
        host._backendRegistry = createDefaultBackendRegistry(host, { vscode });
        const assertConnectionEditable = loadProvider().prototype._assertConnectionEditable;
        store.beforeChange = (values) => assertConnectionEditable.call(host, values);
        try {
            for (const mode of ["enable", "disable", "auto"]) {
                const values = { cmsisDapQuirk: mode };
                assert.strictEqual((await store.update(values)).cmsisDapQuirk, mode);
                assert.strictEqual(settings.get("cmsisDapQuirk"), mode);
            }
            await rejectsCode(
                store.update({ sampleFrequencyHz: 45, cmsisDapQuirk: "invalid" }),
                "CMSIS_DAP_QUIRK_INVALID"
            );
            assert.strictEqual(settings.has("sampleFrequencyHz"), false);
            const lease = coordinator.acquire("liveWatch");
            try {
                await rejectsCode(store.update({ cmsisDapQuirk: "enable" }), "PROBE_CONFIGURATION_BUSY");
                assert.strictEqual(store.snapshot().cmsisDapQuirk, "auto");
                assert.strictEqual((await store.update({ tclPort: 7777 })).tclPort, 7777);
            } finally {
                lease.release();
            }
        } finally {
            dispose();
        }
    });

    await scenario("Agent can disable a finished external GDB hold through native confirmation", async () => {
        const { loadProvider } = require("./helpers/load-provider");
        const { ExternalDebugService } = require("../src/services/externalDebugService");
        const { ProbeCoordinator } = require("../src/probeCoordinator");
        const { store, vscode, context, settings, temp, dispose } = createFixture();
        const enabled = "experimental.externalGdb.enabled";
        settings.set(enabled, true);
        const host = Object.create(loadProvider(vscode).prototype);
        host._backendRegistry = { allSettingKeys: () => [enabled] };
        host._probeCoordinator = new ProbeCoordinator();
        host._debugBridge = {};
        const external = (host._externalDebug = new ExternalDebugService({
            coordinator: host._probeCoordinator,
            state: context.workspaceState,
            settings: () => vscode.workspace.getConfiguration()
        }));
        store.beforeChange = (values) => host._assertConnectionEditable(values);
        store.onChanged = () => external.releaseIfDisabled();
        const prompts = [];
        let approve = false;
        vscode.window = {
            showWarningMessage: async (_title, opts, choice) => {
                prompts.push(opts);
                return approve ? choice : null;
            }
        };
        try {
            const { token } = await external.reserve(temp, {});
            await rejectsCode(store.update({ [enabled]: false }), "EXTERNAL_GDB_PROBE_HELD");
            const session = { configuration: { __emberprobeManagedToken: token } };
            await external.request(session, { command: "attach" });
            await external.finish(session);
            await rejectsCode(store.update({ [enabled]: false }), "EXTERNAL_GDB_PROBE_HELD");
            await external.save({ ...external.marker, cleanupConfirmed: true });
            await rejectsCode(store.update({ [enabled]: false, mcu: "t.cfg" }), "EXTERNAL_GDB_PROBE_HELD");
            assert.strictEqual(prompts.length, 0);
            await rejectsCode(store.update({ [enabled]: false }), "CONFIRMATION_DENIED");
            assert.strictEqual(external.held, true);
            approve = true;
            await store.update({ [enabled]: false });
            assert.strictEqual(prompts.length, 2);
            assert.ok(
                prompts.every((options) => options.modal && options.detail.includes("agent.settingsExternalStop"))
            );
            assert.strictEqual(settings.get(enabled), false);
            assert.strictEqual(host._probeCoordinator.anyActive(), false);
        } finally {
            dispose();
        }
    });

    await scenario("Persist RTT channel mode overrides only after native confirmation", async () => {
        const { store, vscode, settings, dispose } = createFixture();
        const prompts = [];
        let allow = false;
        store.t = require("../src/i18n").t.bind(null, "en");
        vscode.window = {
            async showWarningMessage(_title, options, approve) {
                prompts.push(options);
                return allow ? approve : undefined;
            }
        };
        try {
            const select = (channels) => store.update({ "rtt.channels": channels });
            const ordinary = [0, { index: 1, down: 3, format: "hex" }];
            await select(ordinary);
            for (const mode of ["skip", "trim", "block"]) {
                const channels = [0, { index: 1, mode }];
                await rejectsCode(select(channels), "CONFIRMATION_DENIED");
                const { modal, detail } = prompts.at(-1);
                assert.strictEqual(modal, true);
                assert.ok(
                    detail.includes(`emberprobe.rtt.channels = ${JSON.stringify(channels)} (Workspace settings)`)
                );
                assert.match(detail, /target RAM.*block mode can stall/s);
            }
            assert.deepStrictEqual(settings.get("rtt.channels"), ordinary);
            const mixed = {
                "rtt.channels": [{ index: 0, mode: "block" }],
                sampleFrequencyHz: 45,
                "rtt.logFile.raw": true
            };
            await rejectsCode(store.update(mixed), "CONFIRMATION_DENIED");
            assert.strictEqual(settings.has("sampleFrequencyHz"), false);
            assert.strictEqual(settings.has("rtt.logFile.raw"), false);
            allow = true;
            const updated = await store.update(mixed);
            for (const [key, value] of Object.entries(mixed)) assert.deepStrictEqual(updated[key], value);
            assert.match(prompts.at(-1).detail, /emberprobe\.rtt\.logFile\.raw = true/);
            allow = false;
            await select([1]);
            await select([{ index: 1, format: "text" }]);
            assert.strictEqual(prompts.length, 5);
        } finally {
            dispose();
        }
    });

    await scenario("Read the registered settings and write confirmed values at their VS Code scopes", async () => {
        const { store, vscode, settings, state, temp, dispose } = createFixture();
        const registered = require("../package.json").contributes.configuration.flatMap((group) =>
            Object.keys(group.properties).map((key) => key.slice("emberprobe.".length))
        );
        const writes = [];
        const globalSettings = new Map();
        const folderSettings = new Map();
        const workspaceUri = vscode.workspace.workspaceFolders[0].uri;
        vscode.ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
        vscode.workspace.workspaceFolders.push({ uri: { fsPath: path.join(temp, "secondary") } });
        vscode.workspace.getConfiguration = (_section, uri) => {
            const layers = [globalSettings, settings, ...(uri === workspaceUri ? [folderSettings] : [])];
            const snapshot = new Map(layers.flatMap((layer) => [...layer]));
            return {
                get: (key, fallback) => (snapshot.has(key) ? snapshot.get(key) : fallback),
                inspect: (key) => ({
                    globalValue: globalSettings.get(key),
                    workspaceValue: settings.get(key),
                    workspaceFolderValue: uri === workspaceUri ? folderSettings.get(key) : undefined
                }),
                async update(key, value, target) {
                    writes.push({ key, value, target, uri });
                    layers[target - 1].set(key, value);
                }
            };
        };
        let allow = false;
        let detail;
        vscode.window = {
            showWarningMessage: async (_title, options, approve) => {
                assert.strictEqual(options.modal, true);
                detail = options.detail;
                return allow ? approve : undefined;
            }
        };
        try {
            const snapshot = store.snapshot();
            assert.ok(registered.every((key) => Object.hasOwn(snapshot, key)));
            const values = {
                debugger: "stlink.cfg",
                cubemx2Path: "C:/Tools/STM32CubeMX2.exe",
                openocdPath: "",
                "experimental.externalGdb.target": "localhost:3333",
                "rtt.logFile.directory": temp,
                "rtt.channels": [0, { index: 2, format: "hex", down: 3 }],
                "rtt.searchRange": { address: "0x20000000", size: "0x20000" }
            };
            await rejectsCode(store.update(values), "CONFIRMATION_DENIED");
            assert.strictEqual(writes.length, 0);
            assert.strictEqual(state.size, 0);
            assert.match(detail, /C:\/Tools\/STM32CubeMX2\.exe/);
            assert.match(detail, /emberprobe\.openocdPath = ""/);
            allow = true;
            const updated = await store.update(values);
            for (const [key, value] of Object.entries(values)) assert.deepStrictEqual(updated[key], value, key);
            assert.deepStrictEqual(
                writes.find(({ key }) => key === "cubemx2Path"),
                {
                    key: "cubemx2Path",
                    value: values.cubemx2Path,
                    target: 1,
                    uri: undefined
                }
            );
            assert.deepStrictEqual(
                writes.find(({ key }) => key === "experimental.externalGdb.target"),
                {
                    key: "experimental.externalGdb.target",
                    value: "localhost:3333",
                    target: 3,
                    uri: workspaceUri
                }
            );
            assert.strictEqual(writes.find(({ key }) => key === "rtt.channels").target, 2);
            await rejectsCode(store.update({ "rtt.channels": [0, { index: 0 }] }), "RTT_INVALID_CHANNELS");
            await rejectsCode(
                store.update({ "rtt.searchRange": { address: "0x20000000", size: "0x2000000" } }),
                "RTT_SCAN_RANGE_TOO_LARGE"
            );
            await rejectsCode(
                store.update({ "experimental.externalGdb.target": "bad endpoint" }),
                "EXTERNAL_GDB_INVALID"
            );
            assert.strictEqual(registered.includes("xrdap.spec"), true, "xrdap.spec remains a registered setting");
            allow = false;
            await rejectsCode(store.update({ "xrdap.spec": "tcp:192.168.1.25:3240" }), "CONFIRMATION_DENIED");
            allow = true;
            await rejectsCode(store.update({ "xrdap.spec": "bad-spec" }), "INVALID_CONFIG_VALUE");
            assert.strictEqual(
                (await store.update({ "xrdap.spec": " tcp:192.168.1.25:3240 " }))["xrdap.spec"],
                "tcp:192.168.1.25:3240"
            );
            for (const removedKey of [
                "xrdap.unlimitedPeriodUs",
                "nearDap.mode",
                "nearDap.port",
                "nearDap.wifiHost",
                "nearDap.peer",
                "nearDap.peerSave",
                "nearDap.unlimitedFrequencyHz",
                "nearDap.baudrate",
                "nearDap.sleInterval",
                "nearDap.flashKeepAliveMs",
                "nearDap.memoryAp"
            ]) {
                assert.strictEqual(registered.includes(removedKey), false, removedKey);
                await rejectsCode(store.update({ [removedKey]: "value" }), "UNSUPPORTED_CONFIG");
            }
            const manifest = require("../package.json");
            const hiddenPalette = new Set(
                (manifest.contributes.menus.commandPalette || [])
                    .filter((entry) => entry.when === "false")
                    .map((entry) => entry.command)
            );
            const visiblePalette = manifest.contributes.commands
                .map((entry) => entry.command)
                .filter((command) => !hiddenPalette.has(command));
            assert.deepStrictEqual(visiblePalette, [
                "mcu-vscode.folderDebug",
                "mcu-vscode.folderAttachDebug",
                "mcu-vscode.folderDownload",
                "mcu-vscode.openLiveWatch",
                "mcu-vscode.startRtt",
                "mcu-vscode.stopRtt",
                "mcu-vscode.switchWorkspaceSvd",
                "mcu-vscode.resetWorkspaceConfig"
            ]);
            assert.deepStrictEqual([...hiddenPalette].sort(), ["mcu-vscode.rttClearTerminal", "mcu-vscode.rttFind"]);
            const context = { aborted: false };
            vscode.window.showWarningMessage = async (_title, _options, approve) => {
                context.aborted = true;
                return approve;
            };
            await rejectsCode(store.update({ openocdPath: "other.exe" }, context), "CONFIG_UPDATE_CANCELLED");
            for (const [key, level, field, concurrent] of [
                ["cubemx2Path", 1, "globalValue", "user-cubemx.exe"],
                ["openocdPath", 2, "workspaceValue", "user-openocd.exe"],
                ["experimental.externalGdb.target", 3, "workspaceFolderValue", "localhost:4444"]
            ]) {
                const config = vscode.workspace.getConfiguration("emberprobe", level === 3 ? workspaceUri : undefined);
                const previous = config.get(key);
                const count = writes.length;
                await store.update({ [key]: previous });
                assert.strictEqual(writes.length, count, "An unchanged explicit setting needs no approval or write");
                vscode.window.showWarningMessage = async (_title, _options, approve) => {
                    await config.update(key, concurrent, level);
                    assert.strictEqual(config.get(key), previous, "get retains its original snapshot");
                    assert.strictEqual(config.inspect(key)[field], concurrent, "inspect reads the current target");
                    return approve;
                };
                await rejectsCode(
                    store.update({ [key]: level === 3 ? "localhost:5555" : "new.exe", debugger: "jlink.cfg" }),
                    "CONFIG_UPDATE_STALE"
                );
                assert.strictEqual(store.snapshot()[key], concurrent);
                assert.strictEqual(state.get("debugger"), "stlink.cfg");
            }
        } finally {
            dispose();
        }
    });

    await scenario("reset only clears configuration and respects probe ownership and access decisions", async () => {
        const { ConfigurationStore } = require("../src/services/configurationStore");
        const folderUri = { fsPath: "/ws/fw", toString: () => "file:///ws/fw" };
        const state = new Map([
            ["elfPath", "build/app.elf"],
            ["debugger", "stlink.cfg"],
            ["mcuCore", "stm32f4x.cfg"],
            ["svdPath", "chip.svd"],
            ["mcu.iocPath", "demo.ioc2"],
            ["mcu.preference.probeRsChip", "STM32F407VG"],
            ["mcu.preference.flash.buildBeforeFlash", true],
            ["emberprobeToolchain:file:///ws/fw", "/opt/arm/bin"],
            ["emberprobe.agentAccess", "disabled"],
            ["emberprobe.externalGdbPendingRelease", { cleanupConfirmed: false }],
            ["watchList", [{ name: "important" }]],
            ["custom.key", { nested: true }]
        ]);
        const values = {
            global: new Map([["openocdPath", "C:/global/openocd.exe"]]),
            workspace: new Map([["adapterSpeedKhz", 4000]]),
            folder: new Map([["rtt.channels", [0, 1]]])
        };
        const updated = [];
        let changed = null;
        const makeCfg = (isFolder) => ({
            get: (key, fallback) =>
                isFolder && values.folder.has(key)
                    ? values.folder.get(key)
                    : values.workspace.has(key)
                      ? values.workspace.get(key)
                      : values.global.has(key)
                        ? values.global.get(key)
                        : fallback,
            inspect: (key) => ({
                globalValue: values.global.get(key),
                workspaceValue: isFolder ? undefined : values.workspace.get(key),
                workspaceFolderValue: isFolder ? values.folder.get(key) : undefined
            }),
            update: async (key, value, target) => {
                updated.push({ key, value, target });
                const bucket = target === 1 ? values.global : target === 2 ? values.workspace : values.folder;
                if (value === undefined) bucket.delete(key);
                else bucket.set(key, value);
            }
        });
        const store = new ConfigurationStore({
            vscode: {
                ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
                workspace: {
                    workspaceFolders: [{ name: "fw", uri: folderUri }],
                    getConfiguration: (_section, uri) => makeCfg(Boolean(uri))
                }
            },
            context: {
                workspaceState: {
                    keys: () => [...state.keys()],
                    get: (key) => state.get(key),
                    update: async (key, value) => {
                        if (value === undefined) state.delete(key);
                        else state.set(key, value);
                    }
                }
            },
            cacheKeys: {
                elfPath: "elfPath",
                debugger: "debugger",
                mcuCore: "mcuCore",
                svdPath: "svdPath",
                iocPath: "mcu.iocPath",
                watchList: "watchList"
            },
            onChanged: async (changes) => {
                changed = changes;
            }
        });
        const previousRevision = store.revision;
        const { ExternalDebugService } = require("../src/services/externalDebugService");
        const { ProbeCoordinator } = require("../src/probeCoordinator");
        const coordinator = new ProbeCoordinator();
        const active = coordinator.acquire("download");
        store.beforeChange = () => coordinator.assertAvailable("agentRead");
        await assert.rejects(store.resetWorkspace(), { code: "PROBE_BUSY" });
        assert.ok(state.has("elfPath"));
        active.release();
        const result = await store.resetWorkspace();
        assert.strictEqual(state.get("emberprobe.agentAccess"), "disabled");
        assert.ok(state.has("custom.key"));
        assert.ok(state.has("watchList"));
        const reloaded = new ExternalDebugService({ state: store.context.workspaceState, coordinator });
        assert.ok(reloaded.held);
        assert.strictEqual(values.workspace.size, 0);
        assert.strictEqual(values.folder.size, 0);
        assert.strictEqual(values.global.get("openocdPath"), "C:/global/openocd.exe");
        assert.ok(result.clearedStateKeys.includes("elfPath"));
        assert.ok(result.clearedStateKeys.includes("mcu.preference.probeRsChip"));
        assert.ok(result.clearedStateKeys.includes("mcu.preference.flash.buildBeforeFlash"));
        assert.ok(result.clearedStateKeys.includes("emberprobeToolchain:file:///ws/fw"));
        assert.ok(!result.clearedStateKeys.includes("emberprobe.agentAccess"));
        assert.strictEqual(state.has("mcu.preference.probeRsChip"), false);
        assert.strictEqual(state.has("mcu.preference.flash.buildBeforeFlash"), false);
        assert.strictEqual(state.has("emberprobeToolchain:file:///ws/fw"), false);
        assert.deepStrictEqual(result.clearedSettings, ["adapterSpeedKhz", "fw:rtt.channels"]);
        assert.strictEqual(store.revision, previousRevision + 1);
        assert.deepStrictEqual(changed, {
            reset: true,
            elf: "",
            svd: "",
            mcu: "",
            debugger: "",
            iocPath: ""
        });
    });

    await scenario(
        "reset workspace command clears chip info, SVD bindings, probe selection and runtime caches",
        async () => {
            const { createProvider } = require("./helpers/load-provider");
            const { CACHE_KEYS } = require("../src/cacheKeys");
            const { SELECTED_PROBE_KEY, LEGACY_SUCCESS_KEY } = require("../src/services/probeSelectionStore");
            const { SOURCE_KEY } = require("../src/services/memoryAnalysisController");
            const posted = [];
            const infoMessages = [];
            const panelMessages = [];
            const workspaceSettings = new Map([
                ["adapterSpeedKhz", 4000],
                ["flash.buildBeforeFlash", true]
            ]);
            const globalSettings = new Map([["openocdPath", "C:/global/openocd.exe"]]);
            const makeCfg = () => ({
                get: (key, fallback) =>
                    workspaceSettings.has(key)
                        ? workspaceSettings.get(key)
                        : globalSettings.has(key)
                          ? globalSettings.get(key)
                          : fallback,
                inspect: (key) => ({
                    globalValue: globalSettings.get(key),
                    workspaceValue: workspaceSettings.get(key),
                    workspaceFolderValue: undefined
                }),
                update: async (key, value, target) => {
                    if (target === 2) {
                        if (value === undefined) workspaceSettings.delete(key);
                        else workspaceSettings.set(key, value);
                    }
                }
            });
            let folderUri;
            const env = createProvider({
                vscode: {
                    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
                    Uri: {
                        file: (fsPath) => ({ fsPath, scheme: "file", toString: () => `file://${fsPath}` }),
                        joinPath: (base, ...parts) => {
                            const joined = path.join(base.fsPath, ...parts);
                            return { fsPath: joined, scheme: "file", toString: () => `file://${joined}` };
                        }
                    },
                    workspace: {
                        isTrusted: true,
                        get workspaceFolders() {
                            return folderUri ? [{ name: "fw", uri: folderUri }] : [];
                        },
                        getWorkspaceFolder: () => (folderUri ? { name: "fw", uri: folderUri } : undefined),
                        getConfiguration: () => makeCfg(),
                        findFiles: async () => []
                    },
                    window: {
                        showInformationMessage: (message) => infoMessages.push(message),
                        showWarningMessage: async () => undefined,
                        showErrorMessage: async () => undefined
                    },
                    debug: {}
                }
            });
            folderUri = env.vscode.Uri.file(env.root);
            try {
                const { provider, context } = env;
                provider._webviewView = {
                    visible: true,
                    webview: {
                        postMessage: (message) => {
                            posted.push(message);
                            return Promise.resolve(true);
                        }
                    }
                };
                provider._sidebarReady = true;
                provider._livePanels.set(1, {
                    panelId: 1,
                    watchKey: CACHE_KEYS.watchList,
                    ready: true,
                    latestSamples: new Map([["tick", { name: "tick", value: 1 }]]),
                    post: (message) => panelMessages.push(message)
                });
                provider._connectedProbes.refresh = async () => {};
                provider.refreshOpenOcdStatus = () => {};
                provider._renderWebview = () => Promise.resolve();

                await context.workspaceState.update(CACHE_KEYS.elfPath, path.join(env.root, "app.elf"));
                await context.workspaceState.update(CACHE_KEYS.debugger, "cmsis-dap.cfg");
                await context.workspaceState.update(CACHE_KEYS.mcuCore, "stm32f4x.cfg");
                await context.workspaceState.update(CACHE_KEYS.svdPath, "/svd/device.svd");
                await context.workspaceState.update(CACHE_KEYS.watchList, [{ name: "tick", type: "u32" }]);
                await context.workspaceState.update("emberprobe.agentAccess", "disabled");
                await context.workspaceState.update("mcu.preference.probeRsChip", "STM32F407VG");
                await context.workspaceState.update(SELECTED_PROBE_KEY, {
                    version: 3,
                    probe: "cmsis-dap.cfg",
                    probeSerial: "SER123",
                    family: "cmsis-dap",
                    deviceId: "dev-1",
                    source: "user"
                });
                await context.workspaceState.update(LEGACY_SUCCESS_KEY, { version: 1, probe: "cmsis-dap.cfg" });
                await context.workspaceState.update("mcu.jlinkDriverWarningIgnored", true);
                await context.workspaceState.update(SOURCE_KEY, { "app.elf": { mapFile: "app.map" } });
                await context.workspaceState.update("deployment.activeProfileId", "ext-qspi");
                await context.workspaceState.update("deployment.lastMode", "external");
                await context.workspaceState.update("liveWatch.unlimitedSampling", true);
                await context.workspaceState.update("liveWatch.pointerExpandedOnly", false);
                await context.workspaceState.update("liveWatch.manualSamplingSpeedKhz", 8000);
                await provider._firmwareRecord.record({
                    elf: path.join(env.root, "app.elf"),
                    sha256: "a".repeat(64)
                });
                await provider._svdManager.library.bind(folderUri, "b".repeat(64));

                provider._chipInfoService.info = { core: "Cortex-M4", deviceId: "0x413", uid: "11223344" };
                provider._chipInfoService.infoConnection = { probe: "cmsis-dap.cfg", target: "stm32f4x.cfg" };
                provider._chipInfoService.infoBackend = { id: "openocd" };
                provider._chipInfoService.infoGeneration = 3;
                provider._probeConnectionService.targetReadings.set("dev-1|", { cpuid: "410FC241" });
                provider._probeConnectionService.issuedChecks.set("chk-1", { probe: "cmsis-dap.cfg" });
                provider._probeConnectionService.targetMismatch = { target: "stm32f4x.cfg" };
                provider._resolvedProbeConnection = { probe: "cmsis-dap.cfg" };
                provider._sampling._unlimitedRequested = true;
                provider._sampling.pointerExpandedOnly = false;
                provider._sampling.lastManualSpeedKhz = 8000;
                provider._notices.notify("chip", "chip", { level: "error", key: "chip.readFailed" });
                let chipOutputCleared = false;
                provider._chipOutput = { clear: () => (chipOutputCleared = true) };
                provider._getMemoryAnalysisController().lastRegions = [{ name: "RAM", used: 10, total: 100 }];

                await provider.commandHandlers["mcu-vscode.resetWorkspaceConfig"]();

                assert.strictEqual(provider._chipInfoService.info, null);
                assert.strictEqual(provider._chipInfoService.infoConnection, null);
                assert.strictEqual(provider._chipInfoService.infoBackend, null);
                assert.strictEqual(provider._chipInfoService.infoGeneration, null);
                assert.strictEqual(chipOutputCleared, true);
                assert.ok(
                    posted.some((m) => m.type === "chipInfo" && m.info === null),
                    "reset posts chipInfo: null to clear the sidebar chip card"
                );
                assert.ok(
                    posted.some((m) => m.type === "chipInfoStatus" && m.state === "idle" && m.key === "chip.notRead"),
                    "reset posts idle chipInfoStatus"
                );
                assert.deepStrictEqual(provider._svdManager.library.bindings(), {});
                assert.ok(
                    posted.some((m) => m.type === "svdStatus" && m.state === "idle" && m.key === "svd.notConfigured"),
                    "reset clears workspace SVD binding and notifies sidebar"
                );
                assert.strictEqual(provider._connectedProbes.selection().get(), null);
                assert.strictEqual(context.workspaceState.get("mcu.jlinkDriverWarningIgnored"), undefined);
                assert.strictEqual(provider._probeConnectionService.targetReadings.size, 0);
                assert.strictEqual(provider._probeConnectionService.issuedChecks.size, 0);
                assert.strictEqual(provider._probeConnectionService.targetMismatch, null);
                assert.strictEqual(provider._resolvedProbeConnection, null);
                assert.strictEqual(provider._firmwareRecord.saved(), null);
                assert.strictEqual(context.workspaceState.get(SOURCE_KEY), undefined);
                assert.deepStrictEqual(provider._memoryAnalysisController.lastRegions, []);
                assert.strictEqual(context.workspaceState.get("deployment.activeProfileId"), undefined);
                assert.strictEqual(context.workspaceState.get("deployment.lastMode"), undefined);
                assert.strictEqual(context.workspaceState.get("liveWatch.unlimitedSampling"), undefined);
                assert.strictEqual(context.workspaceState.get("liveWatch.pointerExpandedOnly"), undefined);
                assert.strictEqual(context.workspaceState.get("liveWatch.manualSamplingSpeedKhz"), undefined);
                assert.strictEqual(provider._sampling.unlimitedEnabled(), false);
                assert.strictEqual(provider._sampling.pointerExpandedOnly, true);
                assert.strictEqual(provider._sampling.lastManualSpeedKhz, undefined);
                assert.strictEqual(provider._notices.has("chip", "chip"), false);
                assert.ok(
                    posted.some((m) => m.type === "buildBeforeFlashStatus" && m.enabled === false),
                    "reset syncs buildBeforeFlashStatus back to default"
                );
                assert.ok(panelMessages.some((m) => m.type === "liveUnlimited" && m.enabled === false));
                assert.ok(panelMessages.some((m) => m.type === "pointerSampling" && m.expandedOnly === true));
                // Preserves access decisions, watch list, and global settings.
                assert.strictEqual(context.workspaceState.get("emberprobe.agentAccess"), "disabled");
                assert.deepStrictEqual(context.workspaceState.get(CACHE_KEYS.watchList), [
                    { name: "tick", type: "u32" }
                ]);
                assert.strictEqual(globalSettings.get("openocdPath"), "C:/global/openocd.exe");
                assert.strictEqual(infoMessages.length, 1);
            } finally {
                await env.dispose();
            }
        }
    );

    await scenario("Normalize leading target/ and interface/ prefixes in mcu and debugger config", async () => {
        const { store, state, dispose } = createFixture();
        try {
            const updated = await store.update({
                mcu: "target/stm32h7x.cfg",
                debugger: "interface/cmsis-dap.cfg"
            });
            assert.strictEqual(updated.mcu, "stm32h7x.cfg");
            assert.strictEqual(updated.debugger, "cmsis-dap.cfg");
            assert.strictEqual(state.get("mcu"), "stm32h7x.cfg");
            assert.strictEqual(state.get("debugger"), "cmsis-dap.cfg");

            const vendor = await store.update({ mcu: "target/geehy/apm32f4x.cfg" });
            assert.strictEqual(vendor.mcu, "geehy/apm32f4x.cfg");

            await rejectsCode(store.update({ mcu: "target/../evil.cfg" }), "INVALID_MCU");
            await rejectsCode(store.update({ mcu: "STM32H750VBTx" }), "INVALID_MCU");
            await rejectsCode(store.update({ debugger: "interface/" }), "INVALID_DEBUGGER");
        } finally {
            dispose();
        }
    });

    await scenario("Normalize optional emberprobe. prefix and name offending keys in schema errors", async () => {
        const { store, dispose } = createFixture();
        try {
            const updated = await store.update({ "emberprobe.rtos": "FreeRTOS" });
            assert.strictEqual(updated.rtos, "FreeRTOS");
            await rejectsCode(store.update({ "emberprobe.backend": "probe-rs" }), "CONFIG_KEY_FORBIDDEN");
            await rejectsCode(store.update({ rtos: "FreeRTOS", "emberprobe.rtos": "" }), "INVALID_CONFIG_VALUE");
            await rejectsCode(store.update({ "emberprobe.": "x" }), "UNSUPPORTED_CONFIG");
            await assert.rejects(
                () => store.update({ "rtt.channels": [{ index: 0, unknownChannelField: true }] }),
                (error) =>
                    error.code === "INVALID_CONFIG_VALUE" && /unknownChannelField/.test(String(error.message || ""))
            );
        } finally {
            dispose();
        }
    });
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
