"use strict";
const assert = require("assert");
const { createHash } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const tar = require("tar");
const { scenario } = require("./helpers/scenario");
const { waitFor } = require("./helpers/wait");
const targetManifest = require("../resources/openocd-targets-manifest.json");
const installer = require("../src/openocdInstaller");
const { HPM_TARGETS, LPC_TARGETS, SIFIVE_TARGETS } = require("../src/hardware/boardFlash");
const { buildOpenOcdFlashInvocation } = require("../src/hardware/openocdFlashExec");
const { buildOpenOcdConfigArgs, discoverTargetConfigs } = require("../src/openocdScripts");
const { probeDefaultOpenOcd, shouldUseBundledDefault } = require("../src/openocdChecker");
const { AgentFlashService } = require("../src/services/agentFlashService");
const { OpenOcdStatusService } = require("../src/services/openocdStatusService");
const { createAgentRoutes } = require("../src/services/agentRoutes");
const { resolveExecutablePath, resolveOpenOcdLaunch } = require("../src/openocdScripts");
const { runOpenOcdOnce } = require("../src/services/openocdExec");
const { preflight } = require("../src/hardware/flashCommon");
const { buildFlashProgramCommand } = require("../src/hardware/openocdFlash");
const { buildElf32, minimalElf } = require("./helpers/elf-fixture");
const {
    platformKey,
    getBundledArchive,
    installDir,
    locateOpenOcdBinary,
    installBundledOpenOcd,
    assertSafeEntryPath,
    OPENOCD_BIN
} = installer;

(async () => {
    // Extraction path checks (Zip Slip defence in depth): entries escaping staging are rejected
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "ep-slip-"));
    try {
        assert.doesNotThrow(() => assertSafeEntryPath(staging, "bin/openocd.exe"));
        assert.doesNotThrow(() => assertSafeEntryPath(staging, "xpack-openocd-1.0/scripts/inner.cfg"));
        for (const evil of ["../evil.txt", "/etc/passwd", "a/../../evil"]) {
            assert.throws(
                () => assertSafeEntryPath(staging, evil),
                (error) => error.code === "UNSAFE_ARCHIVE_ENTRY",
                `entry path must be rejected: ${evil}`
            );
        }
        if (process.platform === "win32") {
            assert.throws(
                () => assertSafeEntryPath(staging, "C:\\evil\\openocd.exe"),
                (error) => error.code === "UNSAFE_ARCHIVE_ENTRY"
            );
        }
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }

    // Platform mapping: the current platform maps to a known key or null
    const key = platformKey();
    assert.ok(typeof key === "string" || key === null, "platformKey returns a string or null");
    if (process.platform === "win32" && process.arch === "x64") {
        assert.strictEqual(key, "win32-x64", "win32-x64 maps to a bundled archive key");
    }

    // Shared mock context: asAbsolutePath points at the project root to find bundled archives, globalStorageUri at a
    // temporary extraction directory
    const projectRoot = path.resolve(__dirname, "..");
    const linuxArchive = path.join(projectRoot, "resources", "openocd-linux-x64.tar.gz");
    assert.strictEqual(
        createHash("sha256").update(fs.readFileSync(linuxArchive)).digest("hex"),
        targetManifest.archives.find((item) => item.platform === "linux-x64").sha256,
        "the Linux x64 archive matches the manifest SHA-256 after merging compatibility configs"
    );
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ep-test-"));
    const mockContext = {
        asAbsolutePath: (p) => path.join(projectRoot, p),
        globalStorageUri: { fsPath: tmpBase }
    };
    const archive = getBundledArchive(mockContext);
    assert.strictEqual(shouldUseBundledDefault("/custom/openocd", mockContext), false);
    assert.strictEqual(await probeDefaultOpenOcd("/custom/openocd", mockContext), undefined);
    assert.strictEqual(shouldUseBundledDefault("openocd", { asAbsolutePath: () => "/missing/archive.tar.gz" }), false);
    // The default runtime is this run's one real extraction; its executable also loads the target configurations below.
    let runtime = null;
    if (["linux", "win32"].includes(process.platform) && process.arch === "x64") {
        assert.strictEqual(shouldUseBundledDefault("openocd", mockContext), true);
        assert.strictEqual(shouldUseBundledDefault("", mockContext), true);
        if (process.platform === "linux") assert.strictEqual(archive, linuxArchive);
        const progress = [];
        const [bundled, otherWindow] = await Promise.all([
            probeDefaultOpenOcd("openocd", mockContext, (event) => progress.push(event)),
            probeDefaultOpenOcd("openocd", mockContext)
        ]);
        assert.ok(bundled.found && bundled.compatible, JSON.stringify(bundled));
        assert.ok(otherWindow.found && otherWindow.compatible, JSON.stringify(otherWindow));
        assert.strictEqual(
            otherWindow.path,
            bundled.path,
            "concurrent preparation across windows shares the published runtime"
        );
        assert.strictEqual(bundled.bundled, true);
        assert.strictEqual(bundled.requested, "openocd");
        assert.ok(
            bundled.path.startsWith(tmpBase),
            "the default runtime installs inside the extension's global storage"
        );
        assert.notStrictEqual(bundled.path, "/usr/bin/openocd");
        await scenario("Agent Flash shares bundled default resolution even with system OpenOCD on PATH", async () => {
            const systemBin = path.join(tmpBase, "system", "bin");
            const systemOpenOcd = path.join(systemBin, OPENOCD_BIN);
            fs.mkdirSync(systemBin, { recursive: true });
            fs.writeFileSync(systemOpenOcd, "", { mode: 0o755 });
            const systemScripts = path.join(systemBin, "..", "scripts");
            fs.mkdirSync(path.join(systemScripts, "target"), { recursive: true });
            fs.writeFileSync(path.join(systemScripts, "outside-bundle.cfg"), "");
            const previousPath = process.env.PATH;
            const previousScripts = process.env.OPENOCD_SCRIPTS;
            process.env.PATH = [systemBin, previousPath].filter(Boolean).join(path.delimiter);
            process.env.OPENOCD_SCRIPTS = systemScripts;
            try {
                const elf = path.join(tmpBase, "firmware.elf");
                fs.writeFileSync(elf, minimalElf());
                let openocdPath = "openocd";
                const getConfig = () => ({ elf, openocdPath, debugger: "cmsis-dap.cfg", mcu: "stm32c5x.cfg" });
                const resolver = new OpenOcdStatusService({
                    checker: require("../src/openocdChecker"),
                    context: mockContext,
                    onStatus() {}
                });
                const flash = new AgentFlashService({
                    getConfig,
                    resolveExecutable: (value) => resolver.resolve(value)
                });
                const routes = createAgentRoutes({ _configurationSnapshot: getConfig, _agentFlashService: flash });
                assert.strictEqual(resolveExecutablePath("openocd"), fs.realpathSync(systemOpenOcd));
                const config = await routes["config.get"]({ resolveOpenOcd: true });
                assert.strictEqual(config.openocdPath, "openocd");
                assert.strictEqual(config.resolvedOpenOcdPath, fs.realpathSync(bundled.path));
                const request = await flash.request({ openocd: config.resolvedOpenOcdPath });
                assert.strictEqual(request.executable, config.resolvedOpenOcdPath);
                assert.strictEqual((await flash.request({ openocd: "openocd" })).executable, request.executable);
                assert.match(
                    resolveOpenOcdLaunch(request.executable, request.probe, request.target).targetPath,
                    /[\\/]target[\\/]stm32c5x\.cfg$/
                );
                const plan = await preflight(
                    { workspace: tmpBase },
                    {
                        call: (_workspace, method, params) => {
                            if (method === "config.get") return routes[method](params);
                            assert.strictEqual(method, "probe.list");
                            return {
                                available: true,
                                devices: [{ family: "cmsis-dap", serial: "fixture", id: "fixture" }],
                                notes: []
                            };
                        }
                    }
                );
                assert.strictEqual(plan.ready, true, JSON.stringify(plan.diagnostics));
                assert.strictEqual(plan.openocd, request.executable);
                const checkedScripts = await runOpenOcdOnce({
                    ...request,
                    buildCommands: () => [
                        "noinit",
                        "if {[catch {find outside-bundle.cfg}]} {echo EP_BUNDLED_SCRIPTS}",
                        "shutdown"
                    ]
                });
                assert.strictEqual(checkedScripts.exitCode, 0);
                assert.ok(checkedScripts.openocdTail.includes("EP_BUNDLED_SCRIPTS"));
                await assert.rejects(flash.request({ openocd: systemOpenOcd }), {
                    code: "OPENOCD_EXECUTABLE_MISMATCH"
                });
                openocdPath = "";
                assert.strictEqual((await flash.request({})).executable, request.executable);
            } finally {
                if (previousPath === undefined) delete process.env.PATH;
                else process.env.PATH = previousPath;
                if (previousScripts === undefined) delete process.env.OPENOCD_SCRIPTS;
                else process.env.OPENOCD_SCRIPTS = previousScripts;
            }
        });
        const installedAt = fs.statSync(bundled.path).mtimeMs;
        const reusedProgress = [];
        const reused = await probeDefaultOpenOcd("openocd", mockContext, (event) => reusedProgress.push(event));
        assert.strictEqual(reused.path, bundled.path);
        assert.strictEqual(
            fs.statSync(bundled.path).mtimeMs,
            installedAt,
            "resolving again does not overwrite the cached runtime"
        );
        assert.deepStrictEqual(
            reusedProgress,
            [],
            "reusing a verified runtime reports no install state (no install card flashing during flash/debug)"
        );
        assert.ok(progress.some((event) => event.key === "oc.preparing" && event.state === "preparing"));
        assert.ok(progress.some((event) => event.key === "oc.extracting"));

        // A verified runtime is reused by its size and mtime without starting it again; a stamp change re-verifies.
        const executable = fs.readFileSync(bundled.path);
        const stampAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);
        fs.utimesSync(bundled.path, stampAt, stampAt);
        assert.ok((await probeDefaultOpenOcd("openocd", mockContext)).found, "a new stamp is verified by running it");
        // Windows may briefly retain the executable mapping after the version probe exits.
        const invalidExecutable = Buffer.alloc(executable.length);
        await waitFor(() => {
            try {
                fs.writeFileSync(bundled.path, invalidExecutable);
                return true;
            } catch (error) {
                if (process.platform === "win32" && ["EBUSY", "UNKNOWN"].includes(error.code)) return false;
                throw error;
            }
        }, "OpenOCD test executable remained locked after the version probe");
        fs.utimesSync(bundled.path, stampAt, stampAt);
        const cached = await probeDefaultOpenOcd("openocd", mockContext);
        assert.ok(cached.found && cached.compatible, "an unchanged stamp must not start the executable");
        assert.strictEqual(cached.path, bundled.path);
        fs.utimesSync(bundled.path, stampAt, new Date(stampAt.getTime() + 1000));
        assert.strictEqual((await probeDefaultOpenOcd("openocd", mockContext)).found, false);
        fs.writeFileSync(bundled.path, executable);
        assert.ok((await probeDefaultOpenOcd("openocd", mockContext)).found);

        // A damaged cached runtime must fail without falling back to the affected system build.
        const aside = bundled.path + ".aside";
        fs.renameSync(bundled.path, aside);
        const damaged = await probeDefaultOpenOcd("openocd", mockContext);
        assert.strictEqual(damaged.found, false);
        assert.strictEqual(damaged.errorKey, "oc.prepareFailed");
        assert.match(damaged.error, /缓存验证失败/);
        fs.renameSync(aside, bundled.path);
        runtime = bundled.path;

        const corrupt = path.join(tmpBase, "default-corrupt.tar.gz");
        fs.writeFileSync(corrupt, "not a tar archive");
        const invalid = await probeDefaultOpenOcd("openocd", {
            asAbsolutePath: () => corrupt,
            globalStorageUri: { fsPath: tmpBase }
        });
        assert.strictEqual(invalid.found, false);
        assert.strictEqual(invalid.errorKey, "oc.prepareFailed");
    }
    if (archive) {
        // With a bundled archive for this platform the file must exist and be readable
        assert.ok(fs.existsSync(archive), `bundled archive exists: ${archive}`);
        assert.ok(
            archive.endsWith("openocd-win32-x64.tar.gz") || /\.tar\.gz$/.test(archive),
            "bundled archive is a tar.gz"
        );
    } else {
        // Without a bundled archive for this platform getBundledArchive returns null instead of throwing
        assert.strictEqual(archive, null);
    }

    // installDir: based on the mock context's globalStorageUri
    const dest = installDir(mockContext);
    assert.ok(
        dest.includes(path.join("emberprobe", "openocd")),
        "installDir contains the emberprobe/openocd subdirectory"
    );

    // Installing and replacing run on a small archive with the same layout (into a temporary directory, never the real
    // global storage); its executable is never started.
    if (key) {
        const fixture = path.join(tmpBase, "fixture");
        fs.mkdirSync(path.join(fixture, "bin"), { recursive: true });
        fs.writeFileSync(path.join(fixture, "bin", OPENOCD_BIN), "not an executable");
        const smallArchive = path.join(tmpBase, "small.tar.gz");
        await tar.c({ gzip: true, file: smallArchive, cwd: fixture }, ["bin"]);
        const smallContext = { asAbsolutePath: () => smallArchive, globalStorageUri: { fsPath: tmpBase } };
        const progressCalls = [];
        const result = await installBundledOpenOcd(null, smallContext, (p) => progressCalls.push(p));
        assert.ok(result.ok, `install succeeds, got: ${result.error || JSON.stringify(result)}`);
        assert.ok(result.path, "a successful install returns the executable path");
        assert.ok(result.path.endsWith(OPENOCD_BIN), `path ends with ${OPENOCD_BIN}, got: ${result.path}`);
        assert.ok(fs.existsSync(result.path), "the extracted executable exists");
        assert.ok(progressCalls.length > 0, "extraction reports progress");
        // locateOpenOcdBinary on its own
        const destRoot = installDir(mockContext);
        assert.strictEqual(
            locateOpenOcdBinary(destRoot),
            result.path,
            "locateOpenOcdBinary finds the executable in the extraction directory"
        );

        // A corrupt new archive fails the install, leaving an already working old directory untouched.
        const marker = path.join(destRoot, "existing-install.marker");
        fs.writeFileSync(marker, "keep");
        const rejected = await installBundledOpenOcd(null, smallContext, null, async () => ({
            ok: false,
            error: "simulated runtime failure"
        }));
        assert.strictEqual(rejected.ok, false, "a failed executable check aborts the install");
        assert.ok(fs.existsSync(marker), "a failed executable check keeps the existing OpenOCD");

        const corruptArchive = path.join(tmpBase, "corrupt.tar.gz");
        fs.writeFileSync(corruptArchive, "not a tar archive");
        const corruptContext = {
            asAbsolutePath: () => corruptArchive,
            globalStorageUri: { fsPath: tmpBase }
        };
        const failed = await installBundledOpenOcd(null, corruptContext);
        assert.strictEqual(failed.ok, false, "a corrupt bundled archive fails to install");
        assert.ok(fs.existsSync(marker), "a failed install keeps the existing OpenOCD");
        try {
            fs.rmSync(destRoot, { recursive: true, force: true });
        } catch (e) {
            /* ignore */
        }
    }

    if (runtime) {
        const targets = discoverTargetConfigs(runtime);
        assert.ok(targets.includes("geehy/apm32f0x.cfg"), "the bundled archive includes the APM32F0 target");
        assert.ok(targets.includes("geehy/apm32f1x.cfg"), "the bundled archive includes the APM32F1 target");
        assert.ok(targets.includes("geehy/apm32f4x.cfg"), "the bundled archive includes the APM32F4 target");
        await scenario("Load the packaged board targets without initializing or replacing the selected probe", () => {
            const check = (name, driver, bases, transport, probe = "cmsis-dap.cfg") => {
                assert(targets.includes(name), name);
                const launch = resolveOpenOcdLaunch(runtime, probe, name);
                const config = buildOpenOcdConfigArgs(launch, transport, { adapterSpeedKhz: 800 });
                const inspect = [
                    "echo EP_ADAPTER=[adapter name]",
                    "echo EP_TRANSPORT=[transport select]",
                    "echo EP_CURRENT=[target current]",
                    'foreach b [flash list] {echo "EP_BANK=[dict get $b driver],[dict get $b base],[dict get $b target]"}',
                    "shutdown"
                ];
                const loaded = spawnSync(
                    runtime,
                    [
                        "-c",
                        "noinit",
                        "-c",
                        'proc init {} {error "unexpected init"}',
                        ...config,
                        ...inspect.flatMap((cmd) => ["-c", cmd])
                    ],
                    { cwd: launch.cwd, encoding: "utf8", timeout: 10000, windowsHide: true }
                );
                const output = `${loaded.stdout}\n${loaded.stderr}`;
                assert.ifError(loaded.error);
                assert.strictEqual(loaded.status, 0, output);
                const current = output.match(/^EP_CURRENT=(\S+)/m)?.[1];
                assert(current, output);
                assert(output.includes("EP_ADAPTER=" + (probe === "ftdi/hifive1.cfg" ? "ftdi" : "cmsis-dap")), output);
                assert(output.includes("EP_TRANSPORT=" + (transport === "auto" ? "jtag" : transport)), output);
                assert.deepStrictEqual(
                    output.match(/^EP_BANK=.*$/gm),
                    bases.map((base) => `EP_BANK=${driver},${base},${current}`),
                    output
                );
                return launch;
            };
            for (const name of HPM_TARGETS) {
                const bases = name.includes("5e00") ? ["0x80000000", "0xb0000000"] : ["0x80000000"];
                const launch = check(name, "hpm_xpi", bases, "auto");
                const declarations = (file) =>
                    fs.readFileSync(file, "utf8").match(/^(?:source \[find target\/hpmicro\/|flash bank ).*$/gm);
                assert.deepStrictEqual(
                    declarations(launch.targetPath),
                    declarations(path.join(launch.scriptsRoot, "board", name))
                );
            }
            for (const name of LPC_TARGETS) {
                for (const transport of ["swd", "jtag"]) check(name, "lpcspifi", ["0x14000000"], transport);
            }
            check("fm4_mb9bf568r.cfg", "fm4", ["0x00000000"], "swd");
            check("fm4_s6e2ccaj0a.cfg", "fm4", ["0x00000000", "0x00100000"], "swd");
            for (const name of SIFIVE_TARGETS) {
                const launch = check(name, "fespi", ["0x20000000"], "auto");
                assert.doesNotMatch(
                    fs.readFileSync(launch.targetPath, "utf8"),
                    /^\s*(?:init|halt|flash protect|adapter driver|jlink)\b/m
                );
            }
            check("sifive/hifive1.cfg", "fespi", ["0x20000000"], "auto", "ftdi/hifive1.cfg");
            for (const name of ["bl602.cfg", "bl702.cfg", "bl702l.cfg"]) check(name, "bl602", ["0x23000000"], "auto");
            check("nordic/nrf54l.cfg", "nrf54", ["0x00000000"], "swd");
            check("gigadevice/gd32vf103.cfg", "stm32f1x", ["0x08000000"], "auto");
        });
        await scenario("MCP resolves the exact EVK and rejects bare targets only for programming", async () => {
            const workspace = fs.mkdtempSync(path.join(tmpBase, "evk-"));
            fs.writeFileSync(path.join(workspace, "CMakeLists.txt"), "set(BOARD hpm6750evkmini)\n");
            fs.writeFileSync(path.join(workspace, "app.elf"), buildElf32({ machine: 243 }));
            const call = async (_root, method) =>
                method === "config.get"
                    ? { resolvedOpenOcdPath: runtime, debugger: "cmsis-dap.cfg" }
                    : {
                          available: true,
                          devices: [{ family: "cmsis-dap", serial: "fixture", id: "fixture" }],
                          notes: []
                      };
            const plan = await preflight({ workspace, program: true }, { call });
            assert(plan.ready, JSON.stringify(plan));
            assert.strictEqual(plan.target, "hpmicro/hpm6750evkmini.cfg");
            assert.throws(() => resolveOpenOcdLaunch(runtime, "cmsis-dap.cfg", plan.target, "swd"), {
                code: "OPENOCD_TRANSPORT_INVALID"
            });
            const target = "hpmicro/hpm6750-single-core.cfg";
            const bare = await preflight({ workspace, target, program: true }, { call });
            assert(!bare.ready);
            assert(bare.notes.some((note) => note.includes(plan.target)));
            const launch = resolveOpenOcdLaunch(runtime, "cmsis-dap.cfg", target);
            const request = { launch, target, snapshot: plan.elf };
            assert.throws(() => buildOpenOcdFlashInvocation(request), { code: "OPENOCD_FLASH_TARGET_REQUIRED" });
            assert.doesNotThrow(() => buildOpenOcdFlashInvocation({ ...request, verify: true }));
        });
        // Configuration-only execution: explicit shutdown prevents implicit init or probe access.
        for (const target of targetManifest.targets) {
            const name = target.path.slice("target/".length);
            assert.ok(targets.includes(name), `merged configuration must be discoverable: ${name}`);
            // Board originals may initialize hardware. Only load the reviewed target entries above.
            if (target.canonical.startsWith("board/")) continue;
            const rz = name === "renesas_rz_g2.cfg";
            const load = (config, options = {}) => {
                const loaded = spawnSync(
                    runtime,
                    [
                        "-f",
                        rz ? "interface/dummy.cfg" : "interface/cmsis-dap.cfg",
                        "-c",
                        `transport select ${rz ? "jtag" : "swd"}`,
                        ...Object.entries(options).flatMap(([key, value]) => ["-c", `set ${key} ${value}`]),
                        "-f",
                        config,
                        "-c",
                        "echo EP_TARGETS=[target names]",
                        "-c",
                        "echo EP_BANKS=[flash list]",
                        "-c",
                        "echo EP_ADAPTER=[adapter name]",
                        "-c",
                        "echo EP_TRANSPORT=[transport select]",
                        "-c",
                        "shutdown"
                    ],
                    { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
                );
                const output = `${loaded.stdout || ""}\n${loaded.stderr || ""}`;
                assert.ifError(loaded.error);
                assert.strictEqual(loaded.status, 0, output);
                assert.match(output, /EP_TARGETS=\S+/);
                assert.ok(output.includes(`EP_ADAPTER=${rz ? "dummy" : "cmsis-dap"}`), output);
                assert.ok(output.includes(`EP_TRANSPORT=${rz ? "jtag" : "swd"}`), output);
                return output;
            };
            const output = load(target.path);
            assert.deepStrictEqual(
                output.match(/^EP_.*$/gm),
                load(target.canonical, target.options).match(/^EP_.*$/gm),
                `${name} must retain canonical target/bank declarations and adapter/transport`
            );
            if (name === "rp2040-core0.cfg") assert.match(output, /EP_TARGETS=rp2040\.core0\s*$/m);
            if (/^artery\/at32f43?x-1024\.cfg$/.test(name)) {
                assert.match(
                    output,
                    /name\s+\{?at32f4x\.flash0\}?\s+driver\s+artery_dual\s+base\s+0x0*8000000\s+size\s+0x80000\b/i
                );
                assert.match(
                    output,
                    /name\s+\{?at32f4x\.flash1\}?\s+driver\s+artery_dual\s+base\s+0x0*8080000\s+size\s+0x80000\b/i
                );
            }
            if (target.options?.FLASH_KIB) {
                assert.match(
                    output,
                    /name\s+\{?gd32f30x\.flash0\}?\s+driver\s+gd32f30x\s+base\s+0x0*8000000\s+size\s+0x80000\b/i
                );
                assert.match(
                    output,
                    new RegExp(
                        `name\\s+\\{?gd32f30x\\.flash1\\}?\\s+driver\\s+gd32f30x\\s+base\\s+0x0*8080000\\s+size\\s+0x${(
                            (target.options.FLASH_KIB - 512) *
                            1024
                        ).toString(16)}\\b`,
                        "i"
                    )
                );
            }
        }
        await scenario("GD32 checks identity and actual capacity before opening the programming session", () => {
            const runGuard = (target, idcode, kib) => {
                const mockRead = `proc mrw {address} {if {$address == 0xe0042000} {return ${idcode}}; if {$address == 0x1ffff7e0} {return ${kib}}; error {unexpected address}}`;
                const loaded = spawnSync(
                    runtime,
                    [
                        "-c",
                        "noinit",
                        "-f",
                        "interface/cmsis-dap.cfg",
                        "-c",
                        "transport select swd",
                        "-f",
                        target,
                        "-c",
                        mockRead,
                        "-c",
                        "_run_post_init_commands",
                        "-c",
                        "echo EP_READY=1",
                        "-c",
                        "shutdown"
                    ],
                    { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
                );
                assert.ifError(loaded.error);
                return { status: loaded.status, log: `${loaded.stdout || ""}\n${loaded.stderr || ""}` };
            };
            for (const { path, options } of targetManifest.targets.filter(({ path }) =>
                /target\/gigadevice\/gd32f[13]x0/.test(path)
            )) {
                const idcode = options.CHIPNAME === "gd32f1x0" ? "0x13030410" : "0x17040410";
                const kib = options.FLASH_SIZE / 1024;
                const accepted = runGuard(path, idcode, kib + 0x00100000);
                assert.strictEqual(accepted.status, 0, accepted.log);
                assert.match(accepted.log, /EP_READY=1/);
                for (const [wrongId, wrongKib] of [
                    ["0x10000410", kib],
                    [idcode, 0xffff],
                    [idcode, kib === 16 ? 32 : 16]
                ]) {
                    const denied = runGuard(path, wrongId, wrongKib);
                    assert.notStrictEqual(denied.status, 0, denied.log);
                    assert.match(denied.log, /GD32 Flash bank/);
                    assert.doesNotMatch(denied.log, /EP_READY=1/);
                }
            }
        });
        await scenario("Check phase 2 part IDs, documented capacities and GigaDevice designer", () => {
            const readings = {
                gd32f10x: [0x410fc231, 0x10000410],
                gd32f30x: [0x410fc241, 0x10000414],
                apm32e103: [0x410fc231, 0x000a0414],
                apm32e030: [0x410cc601, 0x00100440],
                ch32f103: [0x410fc231, 0x20000410]
            };
            for (const { path, options } of targetManifest.targets.filter(
                ({ options }) => readings[options?.CHIPNAME]
            )) {
                const [core, defaultId] = readings[options.CHIPNAME];
                const id = options.CHIPNAME === "gd32f10x" && options.FLASH_SIZE > 131072 ? 0x10000414 : defaultId;
                const run = (idcode, size, designer) => {
                    const mrw = `proc mrw {address} { if {$address == 0xe000ed00} {return ${core}}; if {$address == 0xe00fffe4} {return 0x80}; if {$address == 0xe00fffe8} {return ${designer}}; if {$address == 0xe00fffd0} {return 6}; return ${idcode} }`;
                    const loaded = spawnSync(
                        runtime,
                        [
                            "-c",
                            "noinit",
                            "-f",
                            "interface/cmsis-dap.cfg",
                            "-c",
                            "transport select swd",
                            "-f",
                            path,
                            "-c",
                            mrw,
                            "-c",
                            `proc read_memory {args} { return ${size} }`,
                            "-c",
                            "_run_post_init_commands",
                            "-c",
                            "echo EP_READY=1",
                            "-c",
                            "shutdown"
                        ],
                        { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
                    );
                    assert.ifError(loaded.error);
                    return { status: loaded.status, log: `${loaded.stdout || ""}\n${loaded.stderr || ""}` };
                };
                const kib = options.FLASH_SIZE / 1024;
                const accepted = run(id, kib, 0x0c);
                assert.strictEqual(accepted.status, 0, accepted.log);
                assert.match(accepted.log, /EP_READY=1/);
                const denied = run(0, kib, 0x0c);
                assert.notStrictEqual(denied.status, 0, denied.log);
                assert.doesNotMatch(denied.log, /EP_READY=1/);
                if (options.CHIPNAME !== "apm32e030") assert.notStrictEqual(run(id, 0xffff, 0x0c).status, 0);
                if (options.CHIPNAME.startsWith("gd32")) assert.notStrictEqual(run(id, kib, 0x08).status, 0);
            }
        });

        await scenario("Require both selected banks to pass probing before the session starts", () => {
            for (const name of [
                "gigadevice/gd32f30x-3072.cfg",
                "artery/at32f4x-1024.cfg",
                "artery/at32f43x-1024.cfg"
            ]) {
                for (const rejectSecondBank of [false, true]) {
                    const loaded = spawnSync(
                        runtime,
                        [
                            "-c",
                            "noinit",
                            "-f",
                            "interface/cmsis-dap.cfg",
                            "-c",
                            "transport select swd",
                            "-f",
                            `target/${name}`,
                            "-c",
                            `proc flash {op bank} { if {$op ne "probe"} { error "Unexpected operation $op" }; echo "EP_PROBE=$bank"; if {${Number(rejectSecondBank)} && [string match *.flash1 $bank]} { error "Bank 1 unavailable" } }`,
                            "-c",
                            "_run_post_init_commands",
                            "-c",
                            "echo EP_READY=1",
                            "-c",
                            "shutdown"
                        ],
                        { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
                    );
                    assert.ifError(loaded.error);
                    const log = `${loaded.stdout || ""}\n${loaded.stderr || ""}`;
                    assert.match(log, /EP_PROBE=\S+\.flash0/);
                    assert.match(log, /EP_PROBE=\S+\.flash1/);
                    assert.strictEqual(loaded.status === 0, !rejectSecondBank, log);
                    assert.strictEqual(log.includes("EP_READY=1"), !rejectSecondBank, log);
                }
            }
        });

        await scenario("Bundled Jim Tcl blocks unverified deployments before reset or erase", () => {
            const snapshot = path.join(tmpBase, "profile.elf");
            const app = 0x08004000;
            const image = buildElf32({ programHeaders: [{ paddr: app, vaddr: app, filesz: 4 }] });
            fs.writeFileSync(snapshot, image);
            const target = "stm32f4x.cfg";
            const launch = resolveOpenOcdLaunch(runtime, "stlink.cfg", target);
            const connection = {
                elfSha256: createHash("sha256").update(image).digest("hex"),
                deployment: { identity: { target: "STM32F407VG" }, ranges: [[app, app + 4]] }
            };
            const build = () => buildOpenOcdFlashInvocation({ launch, target, snapshot, connection }).commands;
            const commands = build();
            connection.deployment.ranges[0][0]--;
            assert.throws(build, /deployment.changed/);
            connection.deployment.ranges[0][0]++;
            fs.appendFileSync(snapshot, "changed");
            assert.throws(build, /deployment.changed/);
            for (const bad of ["", "uid", "idcode", "cpuid", "size", "bank"]) {
                // No adapter or target is configured. Stub every hardware-facing command.
                const mocks = [
                    "noinit",
                    "proc init {} {}",
                    "proc poll {args} {}",
                    'proc target {arg} {if {$arg eq "current"} {return fixture.cpu}; return {}}',
                    "proc reset {arg} {echo EP_MOCK_RESET}",
                    "proc verify_image {file} {echo EP_MOCK_VERIFY}",
                    "proc read_memory {addr width count} { " +
                        `if {$addr == 0xe000ed00} {return ${bad === "cpuid" ? 0 : "0x410fc241"}}; ` +
                        `if {$addr == 0xe0042000} {return ${bad === "idcode" ? 0 : "0x10000413"}}; ` +
                        `if {$addr == 0x1fff7a10} {return {${bad === "uid" ? "" : "1 2 3"}}}; ` +
                        `if {$addr == 0x1fff7a22 && $width == 16} {return ${bad === "size" ? 512 : "0x0400"}}; error unexpected }`,
                    'proc flash {op args} { if {$op eq "probe"} {return}; ' +
                        `if {$op eq "list"} {return {{name stm32f4x.flash target fixture.cpu driver stm32f2x base 0x08000000 size ${bad === "bank" ? 0 : 1048576}}}}; ` +
                        'if {$op ne "write_image" || [lindex $args 0] ne "erase"} {error unexpected}; echo EP_MOCK_ERASE }'
                ];
                const result = spawnSync(
                    runtime,
                    [...mocks, ...commands].flatMap((c) => ["-c", c]),
                    { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
                );
                assert.ifError(result.error);
                const log = result.stdout + result.stderr;
                assert.equal(result.status === 0, !bad, log);
                for (const marker of [
                    "EP_MOCK_RESET",
                    "EP_MOCK_ERASE",
                    "EP_DEPLOYMENT_OK",
                    "EP_MOCK_VERIFY",
                    "** Verified OK **",
                    "EP_FLASH_STAGE=reset_run"
                ])
                    assert.equal(log.includes(marker), !bad, log);
            }
        });
        await scenario(
            "Bundled stldr parses synthetic ELF without init and mock commands guard external writes",
            () => {
                const { stldrFixture } = require("./helpers/stldr-fixture");
                const { LAYOUT } = require("../src/hardware/stldrInfo");
                const base = 0x90000000;
                const dir = fs.mkdtempSync(path.join(tmpBase, "loader fixture-"));
                const loader = stldrFixture(),
                    bin = Buffer.alloc(4097, 7);
                const hash = (b) => createHash("sha256").update(b).digest("hex");
                fs.writeFileSync(path.join(dir, "application.bin"), bin);
                fs.writeFileSync(path.join(dir, "external.stldr"), loader);
                const external = {
                    uid: "000000010000000200000003",
                    layout: LAYOUT,
                    bytes: bin.length,
                    sector: 4096,
                    sha256: hash(loader),
                    binSha256: hash(bin)
                };
                const target = "stm32h7x.cfg";
                const launch = resolveOpenOcdLaunch(runtime, "cmsis-dap.cfg", target);
                const build = () =>
                    buildOpenOcdFlashInvocation({
                        launch,
                        snapshot: path.join(dir, "firmware.elf"),
                        target,
                        connection: {
                            deployment: {
                                identity: { target: "STM32H750VB", external, eraseRanges: [[base, base + 8192]] },
                                ranges: [[base, base + bin.length]]
                            }
                        }
                    }).commands;
                const commands = build();
                assert.match(commands[1], /^flash bank ep.external stldr/);
                assert.match(commands[2], /^stldr set_loader ep.external/);
                for (const bad of ["", "uid", "capacity", "bank", "write_bank", "verify_bank"]) {
                    // Only the host parser runs. No adapter init, target access or execution.
                    const setup = [
                        "noinit",
                        "adapter driver dummy",
                        "jtag newtap fixture cpu -irlen 4",
                        "target create stm32h7x.cpu0 testee -chain-position fixture.cpu",
                        commands[1],
                        commands[2],
                        "echo EP_PARSED",
                        "proc init {} {}",
                        "proc poll {args} {}",
                        "proc target {op} {return stm32h7x.cpu0}",
                        'proc reset {op} {echo "MOCK_RESET=$op"}',
                        "proc read_memory {addr width count} { if {$addr == 0xe000ed00} {return 0x411fc271}; " +
                            "if {$addr == 0x5c001000} {return 0x10000450}; " +
                            `if {$addr == 0x1ff1e800} {return {1 2 ${bad === "uid" ? 4 : 3}}}; ` +
                            `if {$addr == 0x1ff1e880} {return ${bad === "capacity" ? 256 : 128}}; error unexpected }`,
                        'proc flash {op args} { if {$op eq "probe"} {return}; ' +
                            `if {$op eq "list"} {return {{name ep.external target stm32h7x.cpu0 driver stldr base 0x90000000 size ${bad === "bank" ? 0 : 16777216}}}}; ` +
                            'if {[lindex $args 0] ne "ep.external"} {error unexpected}; ' +
                            'if {$op eq "erase_sector" && $args ne "ep.external 0 1"} {error unexpected}; ' +
                            `echo "MOCK_OP=$op"; if {$op eq "${bad}"} {error failure} }`
                    ];
                    const result = spawnSync(
                        runtime,
                        [...setup, ...commands.slice(3)].flatMap((c) => ["-c", c]),
                        { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
                    );
                    assert.ifError(result.error);
                    const log = result.stdout + result.stderr;
                    assert.match(log, /EP_PARSED/);
                    assert.equal(result.status === 0, !bad, log);
                    assert.equal(log.includes("MOCK_RESET=run"), !bad, log);
                    const ops = Array.from(log.matchAll(/MOCK_OP=(\w+)/g), (m) => m[1]);
                    assert.deepStrictEqual(
                        ops,
                        ["uid", "capacity", "bank"].includes(bad)
                            ? []
                            : bad === "write_bank"
                              ? ["erase_sector", "write_bank"]
                              : ["erase_sector", "write_bank", "verify_bank"],
                        log
                    );
                }
                for (const file of ["external.stldr", "application.bin"]) {
                    fs.appendFileSync(path.join(dir, file), "changed");
                    assert.throws(build, /deployment.changed/);
                    fs.writeFileSync(path.join(dir, file), file.endsWith(".bin") ? bin : loader);
                }
            }
        );
        await scenario("Require complete image coverage across banks before the first erase", () => {
            const start = 0x08000000;
            const boundary = 0x08080000;
            const end = 0x08100000;
            const bank0 = "{name selected.flash0 target selected.cpu base 0x08000000 size 0x80000}";
            const bank1 = "{name selected.flash1 target selected.cpu base 0x08080000 size 0x80000}";
            const other = "{name other.flash target other.cpu base 0x08100000 size 0x10000}";
            const xpi = "{name selected.flash0 target selected.cpu base 0x80000000 size 0x2000000}";
            const hybrid = "{name selected.flash1 target selected.cpu base 0xb0000000 size 0x2000000}";
            for (const [banks, ranges, badAddress] of [
                [
                    `${bank1} ${other} ${bank0}`,
                    [
                        [boundary - 16, boundary + 16],
                        [end - 16, end]
                    ],
                    ""
                ],
                [
                    `${bank0} ${bank1} ${other}`,
                    [
                        [start, start + 16],
                        [end - 16, end + 1]
                    ],
                    "0x08100000"
                ],
                [`${bank0} ${other}`, [[boundary - 16, boundary + 16]], "0x08080000"],
                [
                    `${xpi} ${hybrid}`,
                    [
                        [0x80000000, 0x80000100],
                        [0xb0000000, 0xb0000010]
                    ],
                    ""
                ],
                [`${xpi} ${hybrid}`, [[0x81fffff0, 0x82000001]], "0x82000000"]
            ]) {
                const loaded = spawnSync(
                    runtime,
                    [
                        "-c",
                        "noinit",
                        "-c",
                        "proc target {arg} {return selected.cpu}",
                        "-c",
                        `proc flash {op args} { if {$op eq "list"} { return {${banks}} }; if {$op eq "probe"} { if {$args ni {selected.flash0 selected.flash1}} { error {wrong target} }; echo "EP_PROBE=$args"; return }; echo EP_ERASE=1 }`,
                        "-c",
                        "proc program {file args} {flash write_image erase $file}",
                        "-c",
                        buildFlashProgramCommand('"app.elf"', 0, ranges),
                        "-c",
                        "shutdown"
                    ],
                    { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
                );
                assert.ifError(loaded.error);
                const log = `${loaded.stdout || ""}\n${loaded.stderr || ""}`;
                assert.strictEqual(loaded.status === 0, !badAddress, log);
                assert.strictEqual(log.includes("EP_ERASE=1"), !badAddress, log);
                assert.strictEqual(
                    log.includes("EP_PROBE=selected.flash1"),
                    banks.includes(bank1) || banks.includes(hybrid),
                    log
                );
                assert.match(log, /EP_PROBE=selected\.flash0/);
                if (badAddress) assert.match(log, new RegExp(`EP_FLASH_BOUNDS_ERROR.*${badAddress}`));
            }
        });
        // STM32C5 declares an stldr bank, and every DEV_ID loader resolves inside the bundled scripts.
        assert.ok(targets.includes("stm32c5x.cfg") && targets.includes("stm32c0x.cfg"));
        const c5 = spawnSync(
            runtime,
            [
                "-f",
                "interface/cmsis-dap.cfg",
                "-c",
                "transport select swd",
                "-f",
                "target/stm32c5x.cfg",
                "-c",
                "echo EP_TARGETS=[target names]",
                "-c",
                "echo EP_BANKS=[flash list]",
                ...targetManifest.flashLoaders
                    .filter((loader) => loader.devId)
                    .flatMap((loader) => ["-c", `echo EP_LOADER=[file exists [find ${loader.path}]]`]),
                "-c",
                "shutdown"
            ],
            { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
        );
        const c5Output = `${c5.stdout || ""}\n${c5.stderr || ""}`;
        assert.strictEqual(c5.status, 0, c5Output);
        assert.match(c5Output, /EP_TARGETS=[\s\S]*stm32c5x\.cpu/);
        assert.match(c5Output, /EP_BANKS=[\s\S]*driver\s+stldr\s+base\s+0x08000000/);
        assert.deepStrictEqual(c5Output.match(/^EP_LOADER=.*$/gm), ["EP_LOADER=1", "EP_LOADER=1", "EP_LOADER=1"]);

        const runC5Event = (commands, chipName = "stm32c5x") => {
            const loaded = spawnSync(
                runtime,
                [
                    "-c",
                    `set CHIPNAME ${chipName}`,
                    "-f",
                    path.join(__dirname, "fixtures/openocd-c5-event.cfg"),
                    ...[...commands, "shutdown"].flatMap((command) => ["-c", command])
                ],
                { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
            );
            const output = `${loaded.stdout || ""}\n${loaded.stderr || ""}`;
            assert.ifError(loaded.error);
            assert.strictEqual(loaded.status, 0, output);
            return output;
        };

        await scenario("C5 loader events resolve all device IDs inside a programming procedure", () => {
            for (const chipName of ["stm32c5x", "boardC5"]) {
                for (const loader of targetManifest.flashLoaders.filter((item) => item.devId)) {
                    const output = runC5Event(
                        [
                            `set _ep_devid ${loader.devId}`,
                            "_ep_test_examine; echo EP_EXAMINED=$EXAMINED",
                            "_ep_test_examine; echo EP_REEXAMINED=$EXAMINED"
                        ],
                        chipName
                    );
                    assert.ok(output.includes(`EP_STLDR=set_loader ${chipName}.flash `), output);
                    assert.ok(output.includes(path.basename(loader.path)), output);
                    assert.ok(output.includes(`EP_STLDR=set_size ${chipName}.flash 524288`), output);
                    assert.match(output, /EP_EXAMINED=1/);
                    assert.match(output, /EP_REEXAMINED=1/);
                    assert.strictEqual(output.match(/EP_STLDR=set_loader/g)?.length, 1, output);
                    assert.doesNotMatch(output, /no such variable|Error : No STLDR/);
                }
            }
        });

        await scenario("C5 loader failures leave initialization pending and permit a corrected retry", () => {
            for (const failure of ["missing-file", "unknown-device", "unknown-die-size", "set_loader", "set_size"]) {
                const setup = {
                    "missing-file": "set dev_id_loader(0x45A) flash_loaders/missing.xldr",
                    "unknown-device": "set _ep_devid 0xFFF",
                    "unknown-die-size": "set _ep_devid 0xFFF; set _ep_flash_kb 0xFFFF",
                    set_loader: "set _ep_fail set_loader",
                    set_size: "set _ep_fail set_size"
                }[failure];
                const output = runC5Event([
                    "set _ep_devid 0x45A; set _ep_flash_kb 512; set saved_loader $dev_id_loader(0x45A)",
                    setup,
                    "set rc [catch {_ep_test_examine} msg]; echo EP_FAILURE=$rc; echo EP_MESSAGE=$msg; " +
                        "echo EP_PENDING=$EXAMINED",
                    "set _ep_devid 0x45A; set _ep_flash_kb 512; set _ep_fail {}; set dev_id_loader(0x45A) $saved_loader",
                    "_ep_test_examine; echo EP_RECOVERED=$EXAMINED"
                ]);
                assert.match(output, /EP_FAILURE=1/);
                assert.match(output, /EP_PENDING=0/);
                assert.match(output, /EP_RECOVERED=1/);
                assert.match(output, /EP_STLDR=set_size stm32c5x.flash 524288/);
                if (failure.startsWith("set_")) assert.match(output, /EP_MESSAGE=EP_LOADER_FAILURE/);
                else if (failure === "unknown-die-size") assert.match(output, /Error : No die 0xFFF exists/);
                else assert.match(output, /Error : No STLDR loader file found/);
            }
        });
    }

    try {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch (e) {
        /* ignore */
    }

    console.log("OpenOCD installer tests passed");
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
