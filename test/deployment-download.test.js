"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { checkStldr } = require("../src/backends/openocd/loaderCapability");
const { scenario } = require("./helpers/scenario");
const { createFixture } = require("./helpers/service-fixture");
const { buildElf32 } = require("./helpers/elf-fixture");
const { createProbeRsBackend } = require("../src/backends/probeRs");
const { FlashService } = require("../src/services/flashService");
const { NativeFlashService } = require("../src/services/nativeFlashService");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { physicalElfSegments } = require("../src/services/flashImageBounds");
const { loadProvider } = require("./helpers/load-provider");
const { t } = require("../src/i18n");

async function run() {
    const fixture = createFixture();
    const { vscode, elf, temp, state } = fixture;
    const target = "STM32F407VG",
        app = 0x08004000,
        boot = 0x08000000;
    const config = path.join(temp, "emberprobe.json");
    const profile = {
        id: "demo",
        target,
        partitions: [
            { id: "boot", kind: "flash", role: "bootloader", address: boot, size: 16384 },
            { id: "app", kind: "flash", role: "application", address: app, size: 16384 }
        ],
        images: [
            { id: "app", file: "firmware.elf", partition: "app", role: "application" },
            { id: "boot", file: "boot.bin", partition: "boot", role: "bootloader", address: boot }
        ]
    };
    const save = () => fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1, profiles: [profile] }));
    const original = buildElf32({ programHeaders: [{ paddr: app, vaddr: app, filesz: 4 }] });
    fs.writeFileSync(elf, original);
    fs.writeFileSync(path.join(temp, "boot.bin"), "boot");
    save();
    const folder = vscode.workspace.workspaceFolders[0];
    folder.uri.scheme = "file";
    vscode.workspace.isTrusted = true;
    state.set("mcu.elfPath", elf);
    const probe = { probeSerial: "12345", deviceId: "usb-1" };
    const cfg = { backend: "probe-rs", probeRsChip: target, transport: "swd" };
    let scope = 0,
        accept = true,
        change = () => {},
        uid = "a".repeat(24),
        snapshot,
        reportedDelta = 0;
    const operations = [],
        dialogs = [],
        downloads = [];
    vscode.window = {
        showQuickPick: async (items) => items[scope],
        showWarningMessage: async (title, options, action) => {
            assert(options.modal);
            dialogs.push({ title, action, detail: options.detail });
            change();
            return accept ? action : undefined;
        }
    };
    const Provider = loadProvider(vscode);
    const host = Object.create(Provider.prototype);
    const coordinator = new ProbeCoordinator();
    Object.assign(host, {
        _context: fixture.context,
        commandHandlers: {},
        _probeCoordinator: coordinator,
        _debugBridge: { hasAnySession: false },
        _commandContext: () => ({ folder, cwd: temp }),
        _t: t.bind(null, "en"),
        _nativeSamplingService: { snapshot: () => cfg, requireSelectedProbe: () => probe },
        _firmwareRecord: {
            forget() {
                operations.push("forget");
            },
            record() {
                assert.fail("No composite firmware identity");
            }
        },
        _samplingController: {},
        _rttController: { yieldForRestart() {}, onSessionsChanged() {} }
    });
    Object.defineProperties(host, {
        _notices: { value: { notify() {}, clear() {} } },
        debugLaunch: { value: { liveSession: () => null } },
        _sampling: { value: {} },
        _agentOps: { value: {} },
        _elfView: { value: { refreshBindings: async () => {} } }
    });
    const backend = createProbeRsBackend(host, { vscode });
    const resolved = { backend, facet: backend.facets.flash };
    host._backendRouter = { requireOperation: () => resolved, assertOperationCurrent: () => {} };
    const native = new NativeFlashService({
        getConfig: () => cfg,
        prepareConnection: async () => ({
            chip: target,
            assertCurrent() {},
            ...probe,
            transport: "swd",
            probe: "stlink.cfg",
            adapterSpeedKhz: 1000,
            executableSha256: "c".repeat(64),
            selectionIdentity: {
                deviceId: probe.deviceId,
                serial: probe.probeSerial,
                kind: "usb",
                vendorId: 1,
                productId: 2
            }
        }),
        createProcess: () => {
            let imageBytes;
            return {
                async start(params, command) {
                    assert(coordinator.isActive("download"));
                    operations.push(command);
                    snapshot = params.elf;
                    const bytes = fs.readFileSync(snapshot);
                    const { segments } = physicalElfSegments(bytes);
                    downloads.push(
                        segments.map((s) => [
                            s.loadAddr,
                            bytes.subarray(s.fileOffset, s.fileOffset + s.size).toString("hex")
                        ])
                    );
                    imageBytes = segments.reduce((n, s) => n + s.size, 0);
                    return {
                        chip: target,
                        algorithm: "stm32f4xx_1024",
                        algorithmSha256: "b".repeat(64),
                        imageBytes: imageBytes + reportedDelta
                    };
                },
                async request(command) {
                    operations.push(command);
                    assert(coordinator.isActive("download"));
                    if (command === "flash.attach") return { uid, speedKhz: 1000 };
                    assert.equal(command, "flash.program");
                    return { verifiedBytes: imageBytes, reset: true };
                },
                async stop() {
                    operations.push("stop");
                    return true;
                }
            };
        }
    });
    host._flashService = new FlashService({}, native);
    host.registerCommandHandlers();
    const download = () => host.commandHandlers["mcu-vscode.download"]();
    try {
        await scenario("Switching roots during empty configuration discovery cannot fall back to one ELF", async () => {
            const original = host._commandContext;
            const empty = path.join(temp, "plain");
            fs.mkdirSync(empty);
            host._commandContext = () => ({ folder: { uri: { scheme: "file", fsPath: empty } } });
            const pending = download();
            host._commandContext = original;
            await assert.rejects(pending, { i18nKey: "deployment.changed" });
            assert.equal(downloads.length, 0);
            assert(!coordinator.anyActive());
        });
        await scenario("Folder download cannot bypass a deployment profile", async () => {
            await assert.rejects(host.commandHandlers["mcu-vscode.download"](folder.uri), {
                i18nKey: "deployment.folderDownload"
            });
            assert.equal(dialogs.length, 0);
            assert.equal(downloads.length, 0);
            assert(!coordinator.anyActive());
        });
        await scenario(
            "Sidebar defaults to application, separate full authorization produces one native operation",
            async () => {
                assert.strictEqual(await download(), true);
                assert.deepStrictEqual(downloads[0], [[app, "7f454c46"]]);
                assert(!dialogs[0].detail.includes("boot.bin"));
                assert.deepStrictEqual(operations, ["flash.plan", "flash.attach", "flash.program", "stop", "forget"]);
                assert(!fs.existsSync(snapshot));
                assert(!coordinator.anyActive());
                scope = 1;
                accept = false;
                assert.strictEqual(await download(), null);
                assert.equal(downloads.length, 1);
                accept = true;
                assert.strictEqual(await download(), true);
                assert.deepStrictEqual(downloads[1], [
                    [app, "7f454c46"],
                    [boot, "626f6f74"]
                ]);
                assert.notEqual(dialogs[0].action, dialogs.at(-1).action);
                assert.match(dialogs.at(-1).detail, /boot.bin/);
                assert.equal(operations.filter((x) => x === "flash.program").length, 2);
                assert(!coordinator.anyActive());
            }
        );
        await scenario(
            "Fail closed before attachment on geometry, scope, identity, changed files or trust",
            async () => {
                operations.length = 0;
                scope = 0;
                profile.partitions[0].size--;
                save();
                await assert.rejects(download(), /deployment.sector/);
                profile.partitions[0].size++;
                profile.target = "different";
                save();
                await assert.rejects(download(), /deployment.target/);
                profile.target = target;
                save();
                change = () => fs.appendFileSync(elf, "changed");
                await assert.rejects(download(), /deployment.changed/);
                fs.writeFileSync(elf, original);
                change = () => (probe.probeSerial = "changed");
                await assert.rejects(download(), /deployment.changed/);
                change = () => (vscode.workspace.isTrusted = false);
                await assert.rejects(download(), /deployment.changed/);
                vscode.workspace.isTrusted = true;
                change = () => {};
                assert.deepStrictEqual(operations, []);
                const lease = coordinator.acquire("liveWatch");
                assert.strictEqual(await download(), false);
                lease.release();
                assert(!coordinator.anyActive());
            }
        );
        await scenario("Reject byte-count drift or missing UID and always release ownership", async () => {
            reportedDelta = 1;
            await assert.rejects(download(), /Invalid native Flash plan/);
            assert(!operations.includes("flash.attach"));
            reportedDelta = 0;
            uid = null;
            await assert.rejects(download(), /Missing target UID/);
            assert(!operations.includes("flash.program"));
            assert(!fs.existsSync(snapshot));
            assert(!coordinator.anyActive());
        });
        await scenario("Sidebar routes confirmed profiles through a single guarded OpenOCD launch", async () => {
            const { loadModule } = require("./helpers/load-module");
            const { EventEmitter } = require("events");
            const { PassThrough } = require("stream");
            const { ProbeConnectionService } = require("../src/services/probeConnectionService");
            const { resolveProbeConnection } = require("../src/hardware/probeConnection");
            const pick = {
                version: 3,
                source: "user",
                probe: "stlink.cfg",
                family: "stlink",
                deviceId: "usb-1",
                probeSerial: "12345"
            };
            const options = { debugger: pick.probe, mcu: "stm32f4x.cfg", openocdPath: "openocd" };
            state.set("mcu.debugger", options.debugger);
            state.set("mcu.mcuCore", options.mcu);
            let bundled = true,
                capable = true,
                actualDevice = pick.deviceId,
                partial = false,
                verified = true;
            const checker = {
                shouldUseBundledDefault: (value) => value === "openocd",
                probeDefaultOpenOcd: async () => ({ path: "fake", found: true, bundled })
            };
            const { createOpenOcdBackend } = loadModule("src/backends/openocd/index.js", {
                "./loaderCapability": {
                    checkStldr: async (_vs, _ctx, _run, required) => {
                        assert.equal(required, "fake");
                        return capable;
                    }
                },
                "../../openocdChecker": checker
            });
            const probes = new ProbeConnectionService({
                getConfig: () => options,
                getSuccessfulConnection: () => pick,
                prepareConnection: async (request) => {
                    const inventory = {
                        available: true,
                        partial,
                        devices: [{ family: "stlink", id: actualDevice, serial: pick.probeSerial }]
                    };
                    return { ...resolveProbeConnection(request, inventory), inventory };
                }
            });
            host._probeConnectionService = probes;
            const open = createOpenOcdBackend(host, { vscode });
            const previous = resolved.facet;
            resolved.facet = open.facets.flash;
            resolved.backend = open;
            const launches = [];
            const runner = loadModule("src/openocdRunner.js", {
                "./openocdScripts": {
                    ...require("../src/openocdScripts"),
                    resolveOpenOcdLaunch: () => ({
                        executable: "fake",
                        scriptsRoot: temp,
                        cwd: temp,
                        probePath: path.join(temp, "interface", pick.probe),
                        targetPath: path.join(temp, "target", options.mcu)
                    })
                },
                child_process: {
                    spawn(exe, args, opts) {
                        assert.equal(exe, "fake");
                        assert.strictEqual(opts.shell, false);
                        assert(coordinator.isActive("download"));
                        assert(args.includes("adapter serial 12345"));
                        assert(args.indexOf("init") < args.findIndex((x) => x.includes("EP_DEPLOYMENT_OK")));
                        if (options.mcu === "stm32h7x.cfg") {
                            const setLoader = args.find((arg) => arg.startsWith("stldr set_loader"));
                            snapshot = setLoader.match(/"([^"]+)"$/)[1];
                            assert(fs.existsSync(snapshot));
                            const bin = path.join(path.dirname(snapshot), "application.bin");
                            assert.deepStrictEqual(fs.readFileSync(bin), Buffer.alloc(4097, 42));
                            assert.match(
                                args.at(-1),
                                /flash erase_sector ep.external 0 1; flash write_bank ep.external .*flash verify_bank ep.external/
                            );
                            assert(!args.join(" ").includes("boot.bin"));
                            assert(!args.join(" ").includes("verify_image"));
                            launches.push([0x90000000]);
                        } else {
                            assert(args.findIndex((x) => x.includes("EP_DEPLOYMENT_OK")) < args.length - 1);
                            assert.match(args.at(-1), /program \$file verify reset exit/);
                            snapshot = args.at(-1).match(/_ep_flash_program "([^"]+)"$/)[1];
                            const bytes = fs.readFileSync(snapshot);
                            launches.push(physicalElfSegments(bytes).segments.map((x) => x.loadAddr));
                        }
                        const child = Object.assign(new EventEmitter(), {
                            stdout: new PassThrough(),
                            stderr: new PassThrough()
                        });
                        process.nextTick(() => {
                            child.stderr.write(
                                "EP_DEPLOYMENT_OK\n" +
                                    (verified ? "** Verified OK **\n" : "") +
                                    "EP_FLASH_STAGE=reset_run\n"
                            );
                            child.emit("close", 0);
                        });
                        return child;
                    }
                }
            });
            vscode.EventEmitter = class {
                fire() {}
            };
            vscode.window.createTerminal = () => ({ show() {}, dispose() {} });
            host._flashService = new FlashService(runner, native);
            operations.length = 0;
            try {
                scope = 0;
                assert.strictEqual(await download(), true);
                assert.match(dialogs.at(-1).detail, /0x8004000–0x8007FFF/);
                assert(!dialogs.at(-1).detail.includes("boot.bin"));
                scope = 1;
                accept = false;
                assert.strictEqual(await download(), null);
                accept = true;
                assert.strictEqual(await download(), true);
                assert.match(dialogs.at(-1).detail, /0x8000000–0x8003FFF/);
                assert.deepStrictEqual(launches, [[app], [app, boot]]);
                assert.deepStrictEqual(operations, ["forget", "forget"]);
                assert(!fs.existsSync(snapshot));
                actualDevice = "usb-2";
                await assert.rejects(download(), /deployment.usb/);
                actualDevice = pick.deviceId;
                partial = true;
                await assert.rejects(download(), /deployment.usb/);
                partial = false;
                fixture.settings.set("openocdPath", "custom");
                await assert.rejects(download(), /deployment.openocd/);
                fixture.settings.delete("openocdPath");
                pick.source = "auto";
                await assert.rejects(download(), /deployment.usb/);
                pick.source = "user";
                bundled = false;
                await assert.rejects(download(), /deployment.openocd/);
                bundled = true;
                options.mcu = "stm32f7x.cfg";
                await assert.rejects(download(), /deployment.openocd/);
                options.mcu = "stm32f4x.cfg";
                change = () => {
                    pick.probeSerial = "54321";
                };
                await assert.rejects(download(), /deployment.changed/);
                change = () => {};
                assert.equal(launches.length, 2);
                pick.probeSerial = "12345";
                verified = false;
                await assert.rejects(download(), /deployment result incomplete/);
                assert.equal(launches.length, 3);
                assert(!fs.existsSync(snapshot));
                assert(!coordinator.anyActive());
                await scenario("External BIN requires independent global trust and rechecks loader bytes", async () => {
                    const originalConfig = vscode.workspace.getConfiguration;
                    const originalProfile = structuredClone(profile);
                    const loader = require("./helpers/stldr-fixture").stldrFixture();
                    const sha256 = require("crypto").createHash("sha256").update(loader).digest("hex");
                    const layout = "STM32H750VB-W25Q128-QSPI2";
                    const pin = {
                        board: "fixture",
                        layout,
                        uid: "000000010000000200000003",
                        sha256,
                        applicationBytes: 8192
                    };
                    let globalValue;
                    const loaderPath = path.join(temp, "fixture.stldr");
                    fs.writeFileSync(loaderPath, loader);
                    fs.writeFileSync(path.join(temp, "external.bin"), Buffer.alloc(4097, 42));
                    fs.writeFileSync(
                        elf,
                        buildElf32({ programHeaders: [{ paddr: 0x24000000, vaddr: 0x24000000, filesz: 4 }] })
                    );
                    profile.target = "STM32H750VB";
                    profile.externalLoader = {
                        board: "fixture",
                        layout,
                        sha256,
                        file: "fixture.stldr",
                        symbols: "firmware.elf"
                    };
                    profile.partitions[0].size = 131072;
                    Object.assign(profile.partitions[1], { address: 0x90000000, size: 8192 });
                    Object.assign(profile.images[0], { file: "external.bin", address: 0x90000000 });
                    options.mcu = "stm32h7x.cfg";
                    state.set("mcu.mcuCore", options.mcu);
                    save();
                    vscode.workspace.getConfiguration = () => ({
                        ...originalConfig(),
                        inspect: (key) =>
                            key === "trustedExternalFlash" ? { globalValue, workspaceValue: [pin] } : undefined
                    });
                    verified = true;
                    try {
                        await assert.rejects(download(), /deployment.loaderTrust/);
                        globalValue = [{ ...pin, applicationBytes: 16384 }];
                        await assert.rejects(download(), /deployment.loaderTrust/);
                        globalValue = [pin];
                        accept = false;
                        assert.strictEqual(await download(), null);
                        accept = true;
                        change = () => (globalValue = []);
                        await assert.rejects(download(), /deployment.loaderTrust/);
                        globalValue = [pin];
                        change = () => fs.appendFileSync(loaderPath, "changed");
                        await assert.rejects(download(), /deployment.loaderHash/);
                        fs.writeFileSync(loaderPath, loader);
                        for (const file of [elf, path.join(temp, "external.bin")]) {
                            const before = fs.readFileSync(file);
                            change = () => fs.appendFileSync(file, "changed");
                            await assert.rejects(download(), /deployment.changed/);
                            fs.writeFileSync(file, before);
                            assert.equal(launches.length, 3);
                            assert(!coordinator.anyActive());
                        }
                        change = () => {};
                        capable = false;
                        await assert.rejects(download(), /deployment.externalBackend/);
                        assert.equal(launches.length, 3);
                        capable = true;
                        assert.strictEqual(await download(), true);
                        assert.equal(launches.length, 4);
                        assert.match(dialogs.at(-1).detail, /0x90000000–0x90001FFF/);
                        assert(dialogs.at(-1).detail.includes(pin.uid));
                        assert.match(
                            dialogs.at(-1).detail,
                            /ELF SHA-256 · [a-f0-9]{64}\nBIN SHA-256 · [a-f0-9]{64}\n.*unverified/
                        );
                        assert(!dialogs.at(-1).detail.includes("boot.bin"));
                        assert(!fs.existsSync(snapshot));
                        assert(!coordinator.anyActive());
                    } finally {
                        vscode.workspace.getConfiguration = originalConfig;
                        delete profile.externalLoader;
                        Object.assign(profile, originalProfile);
                        fs.writeFileSync(elf, original);
                        save();
                    }
                });
            } finally {
                probes.dispose();
                resolved.facet = previous;
                resolved.backend = backend;
            }
        });
        await scenario("Loader detection needs a user executable, never loads the workspace file", async () => {
            const exe = path.join(temp, "openocd");
            let globalValue,
                calls = 0;
            const service = {
                workspace: {
                    isTrusted: true,
                    getConfiguration: () => ({ get: () => exe, inspect: () => ({ globalValue }) })
                }
            };
            const run = async (file, args, options) => {
                calls++;
                assert.equal(file, exe);
                assert.equal(options.shell, false);
                assert(args.includes("noinit") && args.includes("adapter driver dummy") && args.includes("shutdown"));
                return { stdout: "stldr set_loader bank_id path/to/stldr", stderr: "" };
            };
            assert(!(await checkStldr(service, {}, run)));
            assert.equal(calls, 0);
            globalValue = exe;
            assert(await checkStldr(service, {}, run));
            service.workspace.isTrusted = false;
            assert(!(await checkStldr(service, {}, run)));
            assert.equal(calls, 1);
            profile.externalLoader = { file: "example.stldr", sha256: "a".repeat(64) };
            save();
            fs.writeFileSync(path.join(temp, "example.stldr"), "mock");
            await assert.rejects(download(), /deployment.loaderOnly/);
            const { buildPlan, loadProfiles } = require("../src/services/deploymentPlan");
            const [p] = await loadProfiles(temp, "emberprobe.json");
            await assert.rejects(buildPlan(temp, p), /deployment.loaderHash/);
        });
    } finally {
        fixture.dispose();
    }
}
run();
