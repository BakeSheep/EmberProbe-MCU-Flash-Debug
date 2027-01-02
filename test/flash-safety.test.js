"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { minimalElf } = require("./helpers/elf-fixture");
const { inspectElf, MAX_ELF_BYTES } = require("../src/elfFile");
const { AgentFlashService } = require("../src/services/agentFlashService");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { BackendRegistry } = require("../src/backends/registry");
const { BackendRouter } = require("../src/backends/router");
const { createBridgedOpenOcdFacets } = require("../src/backends/openocd/bridgedFacets");
const { createOpenOcdAgentFlashHandlers } = require("../src/hardware/openocdFlashExec");
const { FirmwareRecord } = require("../src/services/firmwareRecord");

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-flash-safety-"));
    const file = path.join(root, "firmware.elf");
    const data = minimalElf();
    const digest = crypto.createHash("sha256").update(data).digest("hex");
    await fs.writeFile(file, data);
    try {
        const inspected = await inspectElf(file);
        assert.strictEqual(inspected.sha256, digest);
        const snapshot = path.join(root, "snapshot.elf");
        await inspectElf(file, { snapshot });
        assert.deepStrictEqual(await fs.readFile(snapshot), data);
        await assert.rejects(inspectElf(file, { snapshot }), { code: "EEXIST" });
        await assert.rejects(inspectElf(file, { signal: AbortSignal.abort() }), { code: "ELF_READ_CANCELLED" });
        await assert.rejects(inspectElf(root), { code: "ELF_FILE_INVALID" });
        await fs.writeFile(file, "not elf");
        await assert.rejects(inspectElf(file), { code: "ELF_FILE_INVALID" });
        await fs.writeFile(file, data);
        const large = await fs.open(path.join(root, "large.elf"), "w");
        await large.truncate(MAX_ELF_BYTES + 1);
        await large.close();
        await assert.rejects(inspectElf(path.join(root, "large.elf")), { code: "ELF_TOO_LARGE" });

        // Controlled file handles exercise growth and boundaries without allocating
        // a 64 MiB test buffer or racing another process.
        const originalOpen = fs.open;
        let closed = 0;
        try {
            let total = MAX_ELF_BYTES,
                reported = MAX_ELF_BYTES,
                modified = false;
            fs.open = async () => {
                let offset = 0,
                    stats = 0;
                return {
                    stat: async () => ({ isFile: () => true, size: reported, mtimeMs: modified ? stats++ : 0 }),
                    read: async (buffer) => {
                        const count = Math.min(total - offset, buffer.length);
                        buffer.fill(0);
                        if (offset === 0) data.copy(buffer);
                        offset += count;
                        return { bytesRead: count };
                    },
                    close: async () => {
                        closed++;
                    }
                };
            };
            assert.strictEqual((await inspectElf(file)).size, MAX_ELF_BYTES);
            total++;
            await assert.rejects(inspectElf(file), { code: "ELF_TOO_LARGE" });
            total = data.length;
            reported = total + 1;
            await assert.rejects(inspectElf(file), { code: "ELF_CHANGED_DURING_FLASH_CONFIRMATION" });
            reported = total;
            modified = true;
            await assert.rejects(inspectElf(file), { code: "ELF_CHANGED_DURING_FLASH_CONFIRMATION" });
            assert.strictEqual(closed, 4);
        } finally {
            fs.open = originalOpen;
        }

        const coordinator = new ProbeCoordinator();
        let calls = 0,
            runs = 0,
            busy = false,
            compatible = true,
            exitCode = 0,
            lastSnapshot;
        const executable = process.execPath;
        const service = new AgentFlashService({
            getConfig: () => ({ openocdPath: executable }),
            coordinator,
            authorization: new FlashAuthorization(),
            isDebugActive: () => busy,
            resolveLaunch: (value) => ({ executable: value }),
            check: async () => {
                calls++;
                return { compatible, version: "test" };
            },
            prepare: async (request) => {
                calls++;
                assert.strictEqual(request.injected, undefined);
                return request;
            },
            run: async (options) => {
                runs++;
                const commands = options.buildCommands().join(" ");
                lastSnapshot = commands.match(/(?:program|verify_image)\s+"([^"]+)"/)?.[1];
                assert(lastSnapshot, commands);
                assert.deepStrictEqual(await fs.readFile(lastSnapshot), data);
                options.onLine("EP_VERIFY OK");
                return { exitCode, openocdTail: [], commands: options.buildCommands() };
            }
        });
        const params = {
            elf: file,
            elfSha256: digest,
            probe: "p.cfg",
            target: "t.cfg",
            openocd: executable,
            injected: "ignored"
        };
        const verify = async (options = params) => {
            const authorization = await service.authorize({ ...options, operation: "flash.verify" });
            return service.execute({ ...options, confirmationId: authorization.confirmationId }, true);
        };
        await scenario(
            "Changing the backend during flash preflight invalidates pending plans and prevents execution",
            async () => {
                const registry = new BackendRegistry();
                for (const id of ["openocd", "other"]) {
                    registry.register({
                        id,
                        displayName: id,
                        activationMode: "workspace-selected",
                        transportKinds: ["virtual"],
                        facets: {
                            flash: {
                                supportsAgentFlash: id === "openocd",
                                ...(id === "openocd" ? createOpenOcdAgentFlashHandlers() : {}),
                                download: () => assert.fail("Agent flash used a sidebar route")
                            }
                        }
                    });
                }
                const authorization = new FlashAuthorization();
                let selected = "openocd";
                let switchInPreflight = false;
                const router = new BackendRouter({
                    registry,
                    getConfig: () => ({ backend: selected }),
                    isBusy: () => coordinator.anyActive(),
                    onGenerationChanged: () => authorization.confirmations.clear()
                });
                const routed = new AgentFlashService({
                    coordinator,
                    authorization,
                    getConfig: service.getConfig,
                    getBackendRouter: () => router,
                    isDebugActive: () => false,
                    resolveLaunch: service.resolveLaunch,
                    check: async () => ({ compatible: true }),
                    prepare: async (request) => {
                        if (switchInPreflight) selected = "other";
                        return request;
                    },
                    run: () => assert.fail("a changed route cannot reach the flash executor")
                });
                for (const operation of ["flash.execute", "flash.verify"]) {
                    const request = { ...params, operation };
                    selected = "openocd";
                    switchInPreflight = true;
                    await assert.rejects(routed.authorize(request), { code: "PROBE_CONFIGURATION_CHANGED" });
                    assert.strictEqual(authorization.pending.size, 0);
                    assert.strictEqual(router.activeBackend().id, "other");
                    selected = "openocd";
                    switchInPreflight = false;
                    const { confirmationId } = await routed.authorize(request);
                    assert.ok(confirmationId);
                    switchInPreflight = true;
                    await assert.rejects(routed.execute({ ...params, confirmationId }, operation === "flash.verify"), {
                        code: "PROBE_CONFIGURATION_CHANGED"
                    });
                    assert.strictEqual(authorization.pending.size, 0);
                    assert.strictEqual(coordinator.anyActive(), false);
                }
            }
        );
        for (const key of ["openocd", "executable"])
            for (const method of [
                () => service.authorize({ ...params, [key]: path.join(root, "other.exe") }),
                () => service.execute({ ...params, [key]: path.join(root, "other.exe") }),
                () => service.execute({ ...params, [key]: path.join(root, "other.exe") }, true)
            ])
                await assert.rejects(method(), { code: "OPENOCD_EXECUTABLE_MISMATCH" });
        assert.strictEqual(calls, 0, "no subprocess or preflight may run on mismatch");
        busy = true;
        await assert.rejects(service.execute(params, true), { code: "PROBE_BUSY" });
        busy = false;
        await assert.rejects(service.execute(params), /confirmation/);
        await assert.rejects(service.authorize({ ...params, elfSha256: "wrong" }), {
            code: "ELF_CHANGED_DURING_FLASH_CONFIRMATION"
        });
        const authorized = await service.authorize({
            ...params,
            executable: path.join(path.dirname(executable), ".", path.basename(executable))
        });
        assert(authorized.confirmationRequired);
        assert((await service.execute({ ...params, confirmationId: authorized.confirmationId })).verified);
        await assert.rejects(fs.stat(lastSnapshot), { code: "ENOENT" });
        await assert.rejects(service.execute({ ...params, confirmationId: authorized.confirmationId }), {
            code: "FLASH_CONFIRMATION_INVALID"
        });
        assert((await verify()).verified);
        exitCode = 1;
        assert.strictEqual((await verify()).verified, false);
        compatible = false;
        await assert.rejects(service.execute({ ...params, confirmationId: "pending" }, true), /Incompatible/);
        assert.strictEqual(coordinator.anyActive(), false);
        assert.strictEqual(runs, 3);
        compatible = true;
        const originalPrepare = service.prepare;
        await assert.rejects(service.execute(params, true), /Flash verification confirmation is required/);
        const requestedVerify = await service.authorize({ ...params, operation: "flash.verify" });
        assert(requestedVerify.confirmationRequired);
        assert.strictEqual(runs, 3, "verification must not halt the target before chat confirmation");
        await assert.rejects(service.execute({ ...params, confirmationId: "unknown" }, true), {
            code: "FLASH_CONFIRMATION_INVALID"
        });
        await assert.rejects(service.execute({ ...params, confirmationId: requestedVerify.confirmationId }), {
            code: "FLASH_CONFIRMATION_INVALID"
        });
        const changedConnection = await service.authorize({ ...params, operation: "flash.verify" });
        service.prepare = async (request) => ({ ...request, probeSerial: "changed" });
        await assert.rejects(service.execute({ ...params, confirmationId: changedConnection.confirmationId }, true), {
            code: "FLASH_CONFIRMATION_INVALID"
        });
        assert.strictEqual(runs, 3, "unconfirmed or changed plans must not reach hardware");
        service.prepare = originalPrepare;
        await verify();
        service.run = async (options) => {
            options.onLine("EP_VERIFY FAIL mismatch");
            return { exitCode: 0, openocdTail: [] };
        };
        assert.strictEqual((await verify()).verified, false);
        service.prepare = async () => {
            busy = true;
            return params;
        };
        await assert.rejects(service.execute({ ...params, confirmationId: "pending" }, true), { code: "PROBE_BUSY" });
        busy = false;
        assert.strictEqual(coordinator.anyActive(), false);
        // Snapshot creation and subprocess cancellation both release the lease
        // and remove the private directory, including partially written files.
        const makeTemporary = fs.mkdtemp;
        const openFile = fs.open;
        let temporary;
        fs.mkdtemp = async (...args) => (temporary = await makeTemporary(...args));
        try {
            fs.open = async (name, ...args) => {
                if (String(name).endsWith("firmware.elf")) throw new Error("snapshot creation failed");
                return openFile(name, ...args);
            };
            await assert.rejects(
                service.execute({ ...params, confirmationId: "pending" }, true),
                /snapshot creation failed/
            );
            await assert.rejects(fs.stat(temporary), { code: "ENOENT" });
            assert.strictEqual(coordinator.anyActive(), false);
            fs.open = openFile;
            service.prepare = async (request) => request;
            service.run = async () => {
                throw new Error("cancelled");
            };
            await assert.rejects(verify(), /cancelled/);
            await assert.rejects(fs.stat(temporary), { code: "ENOENT" });
            assert.strictEqual(coordinator.anyActive(), false);
        } finally {
            fs.open = openFile;
            fs.mkdtemp = makeTemporary;
        }
        await scenario("Full access permits validated flash and verify calls and revocation takes effect", async () => {
            let fullAccess = true;
            service.authorization.fullAccess = () => fullAccess;
            service.run = async (options) => {
                options.onLine("EP_VERIFY OK");
                return { exitCode: 0, openocdTail: [] };
            };
            for (const verify of [false, true]) {
                const result = await service.execute(params, verify);
                assert.strictEqual(result.verified, true);
                assert.strictEqual(result.permission.mode, "full");
            }
            await assert.rejects(service.execute({ ...params, elfSha256: "wrong" }), {
                code: "ELF_CHANGED_DURING_FLASH_CONFIRMATION"
            });
            fullAccess = false;
            await assert.rejects(service.execute(params, true), { code: "FLASH_CONFIRMATION_REQUIRED" });
            assert.strictEqual(coordinator.anyActive(), false);
        });
        service.getConfig = () => ({ openocdPath: "" });
        await assert.rejects(service.authorize(params), /Configure OpenOCD/);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }

    await scenario("Hold probe ownership and verify approved flash images", async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-flash-ownership-"));
        let running;
        let release;
        try {
            const elf = path.join(root, "firmware.elf");
            await fs.writeFile(elf, minimalElf());
            const params = {
                elf,
                elfSha256: crypto.createHash("sha256").update(minimalElf()).digest("hex"),
                target: "t.cfg",
                probe: "p.cfg",
                openocd: require("../src/openocdScripts").resolveExecutablePath("openocd")
            };
            const coordinator = new ProbeCoordinator();
            const authorization = new FlashAuthorization();
            const gate = new Promise((resolve) => {
                release = resolve;
            });
            let entered;
            const started = new Promise((resolve) => {
                entered = resolve;
            });
            const service = new AgentFlashService({
                getConfig: () => ({ openocdPath: "openocd" }),
                coordinator,
                authorization,
                isDebugActive: () => false,
                resolveLaunch: () => ({ executable: "openocd" }),
                check: async () => ({ compatible: true }),
                prepare: async (params) => params,
                run: async (options) => {
                    const commands = options.buildCommands().join(" ");
                    assert(commands.includes("verify_image"));
                    // Set work-area to 0 before verifying so OpenOCD falls back to host-side chunked comparison.
                    assert(commands.includes("-work-area-size 0"));
                    entered();
                    await gate;
                    return { exitCode: 0, openocdTail: ["EP_VERIFY OK"] };
                }
            });
            const active = coordinator.acquire("liveWatch");
            try {
                await assert.rejects(service.execute(params, true), (error) => error.code === "PROBE_BUSY");
            } finally {
                active.release();
            }
            await assert.rejects(
                service.execute({ ...params, elfSha256: "changed", confirmationId: "pending" }, true),
                /ELF changed/
            );
            await assert.rejects(service.execute(params), /confirmation/);
            await assert.rejects(service.execute(params, true), /confirmation/);
            const verification = await service.authorize({ ...params, operation: "flash.verify" });
            assert(verification.confirmationRequired);
            running = service.execute({ ...params, confirmationId: verification.confirmationId }, true);
            await Promise.race([started, running]);
            assert.throws(
                () => coordinator.acquire("chipInfo"),
                (error) => error.code === "PROBE_BUSY"
            );
            release();
            assert.strictEqual((await running).verified, true);
            assert.strictEqual(coordinator.anyActive(), false);
            params.confirmationId = authorization.authorize({
                elf: { path: await fs.realpath(elf), sha256: params.elfSha256 },
                target: params.target,
                probe: params.probe,
                openocd: params.openocd
            }).confirmationId;
            service.run = async (options) => {
                const commands = options.buildCommands().join(" ");
                assert(commands.includes("program"));
                // program does its own verify and reset; work-area backup protects the target RAM used as a buffer.
                assert(commands.includes("verify reset exit"));
                assert(!commands.includes("verify_image_checksum"), "Agent flashing must always erase and write");
                assert(commands.includes("-work-area-backup 1"));
                for (const line of [
                    "Info : Reduced speed from 15000 kHz to 12000 kHz (maximum).",
                    "EP_FLASH_SPEED=15000",
                    "EP_FLASH_STAGE=speed_fallback"
                ])
                    options.onLine(line);
                return { exitCode: 0, openocdTail: [] };
            };
            const flashed = await service.execute(params);
            assert.strictEqual(flashed.verified, true);
            assert.strictEqual(flashed.rttYielded, undefined);
            assert.deepStrictEqual(flashed.programming, {
                unchanged: false,
                flashClockKhz: 12000,
                speedFallback: true
            });
            // When RTT held the probe and yielded for flash, the receipt reports rttYielded: true.
            const { confirmationId: _spent, ...planParams } = params;
            const freshPlan = await service.authorize(planParams);
            const rttLease = coordinator.acquire("rtt");
            service.yieldRtt = () => {
                rttLease.release();
                return Promise.resolve();
            };
            const flashedAfterYield = await service.execute({
                ...planParams,
                confirmationId: freshPlan.confirmationId
            });
            assert.strictEqual(flashedAfterYield.verified, true);
            assert.strictEqual(flashedAfterYield.rttYielded, true);
            await assert.rejects(service.execute(params), /invalid/);
        } finally {
            release?.();
            await running?.catch(() => {});
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    await scenario("an Agent flash yields RTT only when the probe can be taken", async () => {
        const coordinator = new ProbeCoordinator();
        const yields = [];
        const service = new AgentFlashService({
            getConfig: () => ({ openocdPath: "openocd" }),
            coordinator,
            authorization: new FlashAuthorization(),
            isDebugActive: () => false,
            yieldRtt: (operation) => {
                yields.push(operation);
                return null;
            }
        });
        const live = coordinator.acquire("liveWatch");
        await assert.rejects(
            service.execute({}),
            (error) =>
                error.code === "PROBE_BUSY" &&
                error.activeOperation === "liveWatch" &&
                error.details?.activeOperation === "liveWatch"
        );
        assert.deepStrictEqual(yields, [], "a flash that cannot start leaves RTT attached");
        live.release();
        const rtt = coordinator.acquire("rtt");
        service.yieldRtt = (operation) => {
            yields.push(operation);
            rtt.release();
            return Promise.resolve();
        };
        await service.execute({}).catch((error) => assert.notStrictEqual(error.code, "PROBE_BUSY"));
        assert.deepStrictEqual(yields, ["agentDownload"]);
    });

    await scenario(
        "Step 3 (B3 & bridged flash): rejects incomplete Agent executors before RTT yield and blocks post-confirmation swaps",
        async () => {
            // 1. B3: supportsAgentFlash + download alone (or partial Agent methods) is rejected before any side effects.
            for (const incompleteFlash of [
                { supportsAgentFlash: true, download() {} },
                { supportsAgentFlash: true, download() {}, prepareAgentRequest: async () => ({}) },
                {
                    supportsAgentFlash: true,
                    download() {},
                    prepareAgentRequest: async () => ({}),
                    prepareAgentIdentity: async () => ({})
                }
            ]) {
                const registry = new BackendRegistry();
                registry.register({
                    id: "incomplete-wireless",
                    displayName: "Incomplete Wireless",
                    activationMode: "workspace-selected",
                    transportKinds: ["tcp"],
                    facets: { flash: incompleteFlash }
                });
                const router = new BackendRouter({
                    registry,
                    defaultBackendId: "incomplete-wireless",
                    getConfig: () => ({ backend: "incomplete-wireless" })
                });
                assert.throws(() => router.requireOperation("flash", { agent: true }), {
                    code: "BACKEND_UNSUPPORTED"
                });
                assert.throws(() => router.requireOperation("flashVerify", { agent: true }), {
                    code: "BACKEND_UNSUPPORTED"
                });
                const coordinator = new ProbeCoordinator();
                let rttYields = 0;
                let ownRttYields = 0;
                let runs = 0;
                let recorded = 0;
                const svc = new AgentFlashService({
                    getConfig: () => ({ backend: "incomplete-wireless", openocdPath: process.execPath }),
                    getBackendRouter: () => router,
                    coordinator,
                    authorization: new FlashAuthorization(),
                    isDebugActive: () => false,
                    yieldRtt: () => {
                        rttYields++;
                    },
                    yieldOwnRtt: () => {
                        ownRttYields++;
                    },
                    run: async () => {
                        runs++;
                        return { exitCode: 0, openocdTail: [], commands: [] };
                    },
                    recordFlashed: () => {
                        recorded++;
                    }
                });
                await assert.rejects(svc.authorize({ elf: "missing.elf", elfSha256: "0".repeat(64) }), {
                    code: "BACKEND_UNSUPPORTED"
                });
                await assert.rejects(svc.execute({ elf: "missing.elf", elfSha256: "0".repeat(64) }), {
                    code: "BACKEND_UNSUPPORTED"
                });
                await assert.rejects(svc.execute({ elf: "missing.elf", elfSha256: "0".repeat(64) }, true), {
                    code: "BACKEND_UNSUPPORTED"
                });
                assert.strictEqual(rttYields, 0);
                assert.strictEqual(ownRttYields, 0);
                assert.strictEqual(runs, 0);
                assert.strictEqual(recorded, 0);
                assert.strictEqual(coordinator.anyActive(), false);
            }

            // 2. Bridged Agent flash: single prepareConnection per execute, endpoint identity verification,
            // same-port device swap rejection, token replay rejection, ELF change rejection, failure cleanup.
            const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-bridged-flash-"));
            try {
                const elfPath = path.join(tempRoot, "app.elf");
                const elfBytes = minimalElf();
                const elfSha = crypto.createHash("sha256").update(elfBytes).digest("hex");
                await fs.writeFile(elfPath, elfBytes);

                let prepareCalls = 0;
                let openCalls = 0;
                let closeCalls = 0;
                let runCalls = 0;
                let recordCalls = 0;
                let evidence = "present";
                let invalidateDuringRun = false;
                let openedDeviceId = "wireless:dev-A";
                let openedSerial = "WL-A";
                let openedTarget = "stm32f4x.cfg";
                let failOpen = false;
                let lastTempSnapshot = "";

                const storageValues = new Map();
                const storage = {
                    get: (k, d) => (storageValues.has(k) ? storageValues.get(k) : d),
                    update: async (k, v) => {
                        if (v === undefined) storageValues.delete(k);
                        else storageValues.set(k, v);
                    }
                };
                const firmwareRecord = new FirmwareRecord(storage);
                const bridgeFacets = createBridgedOpenOcdFacets(
                    {},
                    {
                        backendId: "mock-wireless",
                        prepareConnection: async (req) => {
                            prepareCalls++;
                            return {
                                deviceId: "wireless:dev-A",
                                probeSerial: "WL-A",
                                endpoint: "gw.local:5511",
                                host: "127.0.0.1",
                                port: 5511,
                                target: req.target
                            };
                        },
                        verifyEndpointIdentity: async () => evidence !== "negative",
                        withEndpoint: async (prepared, fn) => {
                            openCalls++;
                            if (failOpen)
                                throw Object.assign(new Error("bridge open cancelled"), { code: "CANCELLED" });
                            try {
                                if (evidence === "missing") return fn({ host: prepared.host, port: prepared.port });
                                return await fn({
                                    host: prepared.host,
                                    port: prepared.port,
                                    deviceId: openedDeviceId,
                                    probeSerial: openedSerial,
                                    target: openedTarget,
                                    selectionIdentity: {
                                        kind: "tcp",
                                        endpoint: prepared.endpoint,
                                        deviceId: openedDeviceId,
                                        serial: openedSerial,
                                        anonymous: false
                                    }
                                });
                            } finally {
                                closeCalls++;
                            }
                        }
                    }
                );
                const registry = new BackendRegistry();
                registry.register({
                    id: "mock-wireless",
                    displayName: "Mock Wireless",
                    activationMode: "workspace-selected",
                    transportKinds: ["tcp"],
                    connectionIdentity: (conn) => ({
                        backendId: "mock-wireless",
                        transportKind: "tcp",
                        endpoint: conn?.endpoint || "gw.local:5511",
                        deviceId: conn?.deviceId || "wireless:dev-A",
                        probeSerial: conn?.probeSerial || "WL-A",
                        target: conn?.target || "stm32f4x.cfg",
                        anonymous: false
                    }),
                    facets: { flash: bridgeFacets.flash }
                });
                const coordinator = new ProbeCoordinator();
                const router = new BackendRouter({
                    registry,
                    defaultBackendId: "mock-wireless",
                    getConfig: () => ({ backend: "mock-wireless" }),
                    isBusy: () => coordinator.anyActive()
                });
                const authorization = new FlashAuthorization({ storage });
                const service = new AgentFlashService({
                    getConfig: () => ({
                        backend: "mock-wireless",
                        openocdPath: process.execPath,
                        mcu: "stm32f4x.cfg",
                        adapterSpeedKhz: 0
                    }),
                    getBackendRouter: () => router,
                    coordinator,
                    authorization,
                    isDebugActive: () => false,
                    resolveLaunch: (exe, probe, target, transport) => ({ executable: exe, probe, target, transport }),
                    check: async () => ({ compatible: true, version: "0.12.0" }),
                    recordFlashed: async (entry) => {
                        recordCalls++;
                        return firmwareRecord.record(entry);
                    },
                    run: async (opts) => {
                        runCalls++;
                        if (invalidateDuringRun) router.invalidateGeneration();
                        const cmds = opts.buildCommands().join(" ");
                        lastTempSnapshot = cmds.match(/program\s+"([^"]+)"/)?.[1] || "";
                        return { exitCode: 0, openocdTail: [], commands: opts.buildCommands() };
                    }
                });

                const reqParams = { elf: elfPath, elfSha256: elfSha, target: "stm32f4x.cfg" };

                // Happy path: prepareConnection called once in authorize and once in execute (no post-confirm second prepare).
                const ticket1 = await service.authorize(reqParams);
                assert.strictEqual(ticket1.confirmationRequired, true);
                assert.strictEqual(prepareCalls, 1);
                const res1 = await service.execute({ ...reqParams, confirmationId: ticket1.confirmationId });
                assert.strictEqual(res1.verified, true);
                assert.strictEqual(prepareCalls, 2, "execute must not run an unconstrained second prepareConnection");
                assert.strictEqual(openCalls, 1);
                assert.strictEqual(closeCalls, 1);
                assert.strictEqual(runCalls, 1);
                assert.strictEqual(recordCalls, 1);
                assert.strictEqual(coordinator.anyActive(), false);
                if (lastTempSnapshot) await assert.rejects(fs.stat(lastTempSnapshot), { code: "ENOENT" });

                // Replay of consumed confirmation token fails with 0 executor/record calls.
                await assert.rejects(service.execute({ ...reqParams, confirmationId: ticket1.confirmationId }), {
                    code: "FLASH_CONFIRMATION_INVALID"
                });
                assert.strictEqual(runCalls, 1);
                assert.strictEqual(recordCalls, 1);

                // Same-port physical device swap after confirmation is blocked before OpenOCD runs!
                const ticket2 = await service.authorize(reqParams);
                openedDeviceId = "wireless:dev-B";
                openedSerial = "WL-B";
                await assert.rejects(service.execute({ ...reqParams, confirmationId: ticket2.confirmationId }), {
                    code: "FLASH_CONFIRMATION_INVALID"
                });
                assert.strictEqual(runCalls, 1, "swapped device must never reach OpenOCD executor");
                assert.strictEqual(recordCalls, 1, "swapped device must never record firmware");
                assert.strictEqual(closeCalls, openCalls, "bridge endpoint must close on identity mismatch");
                assert.strictEqual(coordinator.anyActive(), false);

                // Target mismatch on opened endpoint is blocked before OpenOCD runs.
                openedDeviceId = "wireless:dev-A";
                openedSerial = "WL-A";
                openedTarget = "stm32h7x.cfg";
                const ticket3 = await service.authorize(reqParams);
                await assert.rejects(service.execute({ ...reqParams, confirmationId: ticket3.confirmationId }), {
                    code: "FLASH_CONFIRMATION_INVALID"
                });
                assert.strictEqual(runCalls, 1);
                assert.strictEqual(recordCalls, 1);
                assert.strictEqual(closeCalls, openCalls);
                assert.strictEqual(coordinator.anyActive(), false);

                // Bridge open failure/cancellation cleans up lease and never records firmware.
                openedTarget = "stm32f4x.cfg";
                failOpen = true;
                const ticket4 = await service.authorize(reqParams);
                await assert.rejects(service.execute({ ...reqParams, confirmationId: ticket4.confirmationId }), {
                    code: "CANCELLED"
                });
                assert.strictEqual(runCalls, 1);
                assert.strictEqual(recordCalls, 1);
                assert.strictEqual(coordinator.anyActive(), false);
                failOpen = false;

                for (evidence of ["missing", "negative"]) {
                    const denied = await service.authorize(reqParams);
                    await assert.rejects(service.execute({ ...reqParams, confirmationId: denied.confirmationId }), {
                        code: evidence === "missing" ? "PROBE_IDENTITY_UNVERIFIED" : "FLASH_CONFIRMATION_INVALID"
                    });
                    assert.strictEqual(runCalls, 1);
                    assert.strictEqual(recordCalls, 1);
                    assert.strictEqual(coordinator.anyActive(), false);
                }
                evidence = "present";
                // ELF changed between authorize and execute fails cleanly with 0 executor/record calls.
                const ticket5 = await service.authorize(reqParams);
                await fs.writeFile(elfPath, Buffer.concat([elfBytes, Buffer.from([1, 2, 3, 4])]));
                await assert.rejects(service.execute({ ...reqParams, confirmationId: ticket5.confirmationId }), {
                    code: "ELF_CHANGED_DURING_FLASH_CONFIRMATION"
                });
                assert.strictEqual(runCalls, 1);
                assert.strictEqual(recordCalls, 1);
                assert.strictEqual(coordinator.anyActive(), false);
                await fs.writeFile(elfPath, elfBytes);
                const stale = await service.authorize(reqParams);
                invalidateDuringRun = true;
                const finished = await service.execute({
                    ...reqParams,
                    confirmationId: stale.confirmationId,
                    remember: true
                });
                assert.strictEqual(finished.verified, true);
                assert.ok(finished.permissionWarning);
                assert.strictEqual(authorization.status().saved, false);
                assert.strictEqual(recordCalls, 1);
                assert.strictEqual(coordinator.anyActive(), false);
            } finally {
                await fs.rm(tempRoot, { recursive: true, force: true });
            }
        }
    );

    await scenario(
        "AgentFlashService.plan routes through backend SPI for bridged, custom, and blocked backends without touching local USB OpenOCD",
        async () => {
            const { BackendRegistry } = require("../src/backends/registry");
            const { BackendRouter } = require("../src/backends/router");
            const { createBridgedOpenOcdFacets } = require("../src/backends/openocd/bridgedFacets");
            const { buildElf32 } = require("./helpers/elf-fixture");
            const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-plan-spi-"));
            try {
                const elfPath = path.join(tempRoot, "firmware.elf");
                await fs.writeFile(elfPath, buildElf32());
                let bridgeReady = true;
                let backendId = "bridged-dap";
                const registry = new BackendRegistry();
                const bridgedFacets = createBridgedOpenOcdFacets(
                    {
                        _context: { workspaceState: { get: () => "stm32f4x.cfg" } },
                        _resolveOpenOcdPath: async () => process.execPath
                    },
                    {
                        vscode: { workspace: { getConfiguration: () => ({ get: (_k, f) => f }) } },
                        backendId: "bridged-dap",
                        prepareConnection: async () => ({ serialPort: "COM9" }),
                        withEndpoint: async (_p, task) => task({ host: "127.0.0.1", port: 5000 }),
                        checkPlanReady: () =>
                            bridgeReady ? { ready: true } : { ready: false, message: "Select a wireless board first." }
                    }
                );
                registry.register({
                    id: "bridged-dap",
                    displayName: "Bridged DAP",
                    activationMode: "workspace-selected",
                    transportKinds: ["tcp"],
                    facets: { flash: bridgedFacets.flash }
                });
                registry.register({
                    id: "custom-spi",
                    displayName: "Custom SPI",
                    activationMode: "workspace-selected",
                    transportKinds: ["virtual"],
                    facets: {
                        flash: {
                            supportsAgentFlash: true,
                            prepareAgentRequest: async (p) => {
                                if (p.target === "bad-req") throw new Error("Rejected request");
                                return { target: p.target || "CUSTOM_CHIP", probe: "virtual-0", transport: "swd" };
                            },
                            prepareAgentIdentity: async () => ({}),
                            executeAgentFlash: async () => ({ verified: true }),
                            download: async () => ({})
                        }
                    }
                });
                registry.register({
                    id: "no-flash",
                    displayName: "No Flash",
                    activationMode: "workspace-selected",
                    transportKinds: ["virtual"],
                    facets: {}
                });
                const router = new BackendRouter({
                    registry,
                    getConfig: () => ({ get: (k, f) => (k === "backend" ? backendId : f) })
                });
                const afs = new AgentFlashService({
                    getConfig: () => ({
                        backend: backendId,
                        mcu: "stm32f4x.cfg",
                        openocdPath: process.execPath,
                        elf: elfPath
                    }),
                    resolveExecutable: async (v) => v,
                    cwd: () => tempRoot,
                    resolveLaunch: (executable, probe, target) => ({ executable, probe, target }),
                    check: async () => ({ compatible: true, version: "0.12.0" }),
                    getBackendRouter: () => router
                });

                const okBridged = await afs.plan({ elf: elfPath, adapterSpeedKhz: 4000 });
                assert.strictEqual(okBridged.ready, true);
                assert.strictEqual(okBridged.backend, "bridged-dap");
                assert.strictEqual(okBridged.usesOpenOcdScripts, true);
                assert.strictEqual(okBridged.probe, "cmsis-dap-tcp.cfg");
                assert.strictEqual(okBridged.adapterSpeedKhz, 4000);

                const badTransport = await afs.plan({ elf: elfPath, transport: "jtag" });
                assert.strictEqual(badTransport.ready, false);
                assert.ok(badTransport.notes.some((n) => /only supports SWD/.test(n)));

                const badSerial = await afs.plan({ elf: elfPath, probeSerial: "USB123" });
                assert.strictEqual(badSerial.ready, false);
                assert.ok(badSerial.notes.some((n) => /probe serial override/.test(n)));

                await assert.rejects(afs.plan({ workspace: os.tmpdir(), elf: elfPath }), {
                    code: "PATH_OUTSIDE_WORKSPACE"
                });
                await assert.rejects(afs.plan({ elf: path.join(os.tmpdir(), "outside.elf") }), {
                    code: "PATH_OUTSIDE_WORKSPACE"
                });
                await assert.rejects(afs.plan({ elf: "../outside.elf" }), {
                    code: "PATH_OUTSIDE_WORKSPACE"
                });

                bridgeReady = false;
                const notReadyBridged = await afs.plan({ elf: elfPath });
                assert.strictEqual(notReadyBridged.ready, false);
                assert.ok(notReadyBridged.notes.some((n) => /Select a wireless board/.test(n)));

                backendId = "custom-spi";
                const okCustom = await afs.plan({ elf: elfPath, program: false });
                assert.strictEqual(okCustom.ready, true);
                assert.strictEqual(okCustom.backend, "custom-spi");
                assert.strictEqual(okCustom.usesOpenOcdScripts, false);

                const badCustom = await afs.plan({ elf: path.join(tempRoot, "missing.elf"), target: "bad-req" });
                assert.strictEqual(badCustom.ready, false);
                assert.ok(badCustom.diagnostics.length >= 2);

                backendId = "no-flash";
                const blocked = await afs.plan({ elf: elfPath });
                assert.strictEqual(blocked.ready, false);
                assert.strictEqual(blocked.diagnostics[0].error.code, "BACKEND_UNSUPPORTED");
            } finally {
                await fs.rm(tempRoot, { recursive: true, force: true });
            }
        }
    );

    console.log("Flash executable policy and bounded ELF tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
