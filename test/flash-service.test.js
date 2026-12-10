"use strict";

const { scenario } = require("./helpers/scenario");
const { waitFor } = require("./helpers/wait");

const assert = require("assert");
const { FlashService } = require("../src/services/flashService");
const { NativeFlashService } = require("../src/services/nativeFlashService");
const { AgentFlashService } = require("../src/services/agentFlashService");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { ProbeRsProcess } = require("../src/probeRsProcess");
const { acquireTerminal } = require("../src/openocdRunner");
const { nativeSamplerFixture } = require("./helpers/native-sampler-fixture");
const { EventEmitter } = require("events");
const { inspectElf } = require("../src/elfFile");
const fs = require("fs");
const path = require("path");
const { minimalElf } = require("./helpers/elf-fixture");
const { normalizeFileIdentity } = require("../src/fileIdentity");
const { createFixture } = require("./helpers/service-fixture");
(async () => {
    const fixture = createFixture();
    const { elf } = fixture;
    try {
        let flashOptions;
        fs.writeFileSync(elf, minimalElf());
        const flash = new FlashService({
            runOpenOcd: async (_vscode, options, progress) => {
                flashOptions = options;
                progress({ stage: "done" });
                return { ok: true };
            }
        });
        const progress = [];
        assert.deepStrictEqual(await flash.download({}, { elf }, (event) => progress.push(event)), { ok: true });
        assert.notStrictEqual(flashOptions.elf, elf);
        assert.strictEqual(
            flashOptions.originalElf,
            normalizeFileIdentity(await fs.promises.realpath(elf)),
            "original image identity resolves Windows short-name aliases"
        );
        assert.strictEqual(
            fs.existsSync(flashOptions.elf),
            false,
            "private image is removed after confirmed completion"
        );
        assert.deepStrictEqual(progress, [{ stage: "done" }]);
        let started = false;
        const guarded = new FlashService({
            runOpenOcd: async () => {
                started = true;
            }
        });
        await assert.rejects(
            guarded.download(
                {},
                {
                    elf,
                    prepare: async () => ({ selectionIdentity: { kind: "usb", anonymous: true, attachmentId: "" } })
                }
            ),
            { code: "PROBE_IDENTITY_UNVERIFIED" }
        );
        assert.strictEqual(started, false, "Unverified anonymous USB attachments cannot start a download");
        await guarded.download(
            {},
            {
                elf,
                prepare: async () => ({
                    selectionIdentity: { kind: "usb", anonymous: true, attachmentId: "arrival-1" }
                })
            }
        );
        assert.strictEqual(started, true);
    } finally {
        fixture.dispose();
    }

    await scenario("Download the selected image even when preparation replaces its file", async () => {
        const fs = require("fs/promises");
        const os = require("os");
        const path = require("path");
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-flash-image-"));
        try {
            const image = path.join(root, "selected.elf"),
                before = minimalElf("approved"),
                after = minimalElf("replaced");
            await fs.writeFile(image, before);
            let consumed;
            const flash = new FlashService({
                runOpenOcd: async (_vscode, options) => {
                    consumed = await fs.readFile(options.elf);
                }
            });
            await flash.download(
                {},
                {
                    elf: image,
                    prepare: async () => {
                        await fs.writeFile(image, after);
                        return {};
                    }
                }
            );
            assert.deepStrictEqual(consumed, before);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    await scenario("Native download checks the selected algorithm and chip capacity before attaching", async () => {
        const fixture = createFixture();
        try {
            fs.writeFileSync(fixture.elf, minimalElf());
            const config = {
                backend: "probe-rs",
                probeRsChip: "CH32F103C8U6",
                probeRsTargetDescription: "",
                transport: "swd",
                openocdPath: "missing-openocd"
            };
            const plan = {
                chip: "CH32F103C8T6",
                algorithm: "ch32-v1-usr",
                algorithmSha256: "a".repeat(64),
                imageBytes: 65536
            };
            let attaches = 0;
            let stopped = 0;
            let programmed = 0;
            const native = new NativeFlashService({
                getConfig: () => config,
                prepareConnection: async () => ({
                    chip: config.probeRsChip,
                    nativeExecutable: fixture.elf,
                    selectionIdentity: { vendorId: 1, productId: 2, serial: "ABC" },
                    adapterSpeedKhz: 1000,
                    transport: "swd",
                    assertCurrent() {}
                }),
                createProcess: () => ({
                    async start(params, method) {
                        assert.equal(method, "flash.plan");
                        assert.equal(params.chip, plan.chip);
                        return plan;
                    },
                    async request(method) {
                        if (method === "flash.attach") {
                            attaches++;
                            return { uid: "1".repeat(24), speedKhz: 1000 };
                        }
                        assert.equal(method, "flash.program");
                        programmed++;
                        return { verifiedBytes: plan.imageBytes, reset: true };
                    },
                    async stop() {
                        stopped++;
                        return true;
                    }
                })
            });
            const flash = new FlashService(
                { runOpenOcd: () => assert.fail("Native download must use probe-rs") },
                native
            );
            const download = () =>
                flash.download(
                    {},
                    {
                        backend: config.backend,
                        cwd: fixture.temp,
                        elf: fixture.elf,
                        prepare: () => assert.fail("Native download must skip OpenOCD preflight")
                    }
                );
            assert.equal((await download()).verifiedBytes, 65536);
            plan.algorithm = "ch32-v1-opt";
            await assert.rejects(download(), { code: "PROBE_RS_PROTOCOL_ERROR" });
            plan.algorithm = "ch32-v1-usr";
            plan.imageBytes++;
            await assert.rejects(download(), { code: "PROBE_RS_PROTOCOL_ERROR" });
            config.probeRsChip = "GD32F303RIT6";
            plan.chip = "GD32F303RI";
            plan.algorithm = "gd32f303_dual";
            plan.imageBytes = 2 * 1024 * 1024;
            assert.equal((await download()).verifiedBytes, plan.imageBytes);
            assert.equal(attaches, 2);
            assert.equal(programmed, 2);
            assert.equal(stopped, 4);
        } finally {
            fixture.dispose();
        }
    });

    await scenario(
        "Native Flash plans offline and rechecks the remembered physical target before programming",
        async () => {
            const fixture = createFixture();
            try {
                fs.writeFileSync(fixture.elf, minimalElf());
                const original = await inspectElf(fixture.elf);
                const config = {
                    backend: "probe-rs",
                    probeRsChip: "STM32H750VB",
                    transport: "swd",
                    debugger: "cmsis-dap.cfg"
                };
                const reported = {
                    chip: config.probeRsChip,
                    uid: "1".repeat(24),
                    algorithm: "stm32h7x_2048",
                    algorithmSha256: "a".repeat(64),
                    imageBytes: 16,
                    speedKhz: 1000
                };
                const connection = {
                    chip: config.probeRsChip,
                    nativeExecutable: fixture.elf,
                    probe: "cmsis-dap.cfg",
                    probeSerial: "ABC",
                    selectionIdentity: { family: "cmsis-dap", vendorId: 1, productId: 2, serial: "ABC" },
                    transport: "swd",
                    adapterSpeedKhz: 4000,
                    assertCurrent() {}
                };
                const commands = [];
                let plans = 0;
                let stops = 0;
                let attempted = 0;
                let forgotten = 0;
                let yielded = 0;
                let resultUnknown = false;
                let record;
                const native = new NativeFlashService({
                    getConfig: () => config,
                    prepareConnection: async () => connection,
                    forgetFirmware: async () => forgotten++,
                    createProcess: () => ({
                        async start(params, method) {
                            plans++;
                            assert.equal(method, "flash.plan");
                            assert.equal((await inspectElf(params.elf)).sha256, original.sha256);
                            assert.deepEqual(params.probe, {
                                vendorId: 1,
                                productId: 2,
                                serial: "ABC",
                                speedKhz: 4000,
                                protocol: "swd"
                            });
                            const { uid: _uid, speedKhz: _speedKhz, ...plan } = reported;
                            return plan;
                        },
                        async request(method) {
                            commands.push(method);
                            if (method === "flash.attach") return { uid: reported.uid, speedKhz: reported.speedKhz };
                            if (method === "flash.program") attempted++;
                            if (resultUnknown) throw new Error("Connection lost during Flash");
                            return { verifiedBytes: reported.imageBytes, reset: method === "flash.program" };
                        },
                        async stop() {
                            stops++;
                            return true;
                        }
                    })
                });
                const coordinator = new ProbeCoordinator();
                const storage = new Map();
                const agent = new AgentFlashService({
                    getConfig: () => config,
                    cwd: () => fixture.temp,
                    nativeFlash: native,
                    coordinator,
                    authorization: new FlashAuthorization({
                        storage: {
                            get: (key) => storage.get(key),
                            update: async (key, value) => storage.set(key, value)
                        }
                    }),
                    yieldOwnRtt: () => assert.fail("Native plan must leave an active RTT session alone"),
                    yieldRtt: () => yielded++,
                    isDebugActive: () => false,
                    resolveExecutable: () => assert.fail("probe-rs must not resolve OpenOCD"),
                    recordFlashed: (entry) => {
                        record = entry;
                    }
                });
                const input = { elf: original.path, elfSha256: original.sha256 };
                await assert.rejects(agent.execute(input), { code: "FLASH_CONFIRMATION_REQUIRED" });
                const rtt = coordinator.acquire("rtt");
                const denied = await agent.authorize({ ...input, operation: "flash.verify" });
                assert.equal(coordinator.isActive("rtt"), true);
                assert.equal(denied.confirmationRequired, true);
                assert.equal(denied.native.targetUid, undefined);
                assert.match(denied.question, /clear hardware breakpoints/);
                rtt.release();

                const changedAlgorithm = await agent.authorize(input);
                reported.algorithmSha256 = "b".repeat(64);
                await assert.rejects(agent.execute({ ...input, confirmationId: changedAlgorithm.confirmationId }), {
                    code: "FLASH_CONFIRMATION_INVALID"
                });
                assert.deepEqual(commands, [], "missing, denied and stale approvals never open the probe");
                assert.equal(yielded, 0, "unauthorized requests do not interrupt RTT");

                const verify = await agent.authorize({ ...input, operation: "flash.verify" });
                const verification = await agent.execute({ ...input, confirmationId: verify.confirmationId }, true);
                assert.equal(verification.verifiedBytes, 16);
                assert.equal(record, undefined);
                assert.deepEqual(commands.splice(0), ["flash.attach", "flash.verify"]);

                for (const [key, changed] of [
                    ["uid", "2".repeat(24)],
                    ["speedKhz", 800]
                ]) {
                    const program = await agent.authorize(input);
                    const programmed = await agent.execute({
                        ...input,
                        confirmationId: program.confirmationId,
                        remember: true
                    });
                    assert.equal(programmed.programming.flashClockKhz, reported.speedKhz);
                    assert.equal(record.sha256, original.sha256);
                    assert.equal(record.connection.native.targetUid, reported.uid);
                    assert.deepEqual(commands.splice(0), ["flash.attach", "flash.program"]);
                    assert.equal((await agent.authorize(input)).mode, "workspace");
                    assert.deepEqual(commands, []);
                    assert.equal((await agent.execute(input)).permission.mode, "workspace");
                    assert.deepEqual(commands.splice(0), ["flash.attach", "flash.program"]);
                    reported[key] = changed;
                    await assert.rejects(agent.execute(input), { code: "FLASH_CONFIRMATION_REQUIRED" });
                    assert.deepEqual(
                        commands.splice(0),
                        ["flash.attach"],
                        "changed attached identity blocks programming"
                    );
                    assert.equal((await agent.authorize(input)).confirmationRequired, true);
                    await assert.rejects(agent.execute({ ...input, confirmationId: program.confirmationId }), {
                        code: "FLASH_CONFIRMATION_INVALID"
                    });
                    assert.deepEqual(commands, []);
                }

                resultUnknown = true;
                const once = await agent.authorize(input);
                await assert.rejects(agent.execute({ ...input, confirmationId: once.confirmationId }), {
                    code: "PROBE_RS_FLASH_RESULT_UNKNOWN",
                    details: { resultUnknown: true }
                });
                assert.deepEqual(commands, ["flash.attach", "flash.program"]);
                assert.equal(attempted, 5);
                assert.equal(yielded, 8);
                assert.equal(forgotten, 1);
                assert.equal(stops, plans);
                assert.equal(coordinator.anyActive(), false);
            } finally {
                fixture.dispose();
            }
        }
    );
    await scenario(
        "native Flash holds the lease through invalid responses and refuses to replay an attachment",
        async () => {
            const fixture = createFixture();
            try {
                fs.writeFileSync(fixture.elf, minimalElf());
                const { sha256 } = await inspectElf(fixture.elf);
                const config = { backend: "probe-rs", probeRsChip: "STM32F407VG", transport: "swd" };
                const connection = {
                    chip: config.probeRsChip,
                    nativeExecutable: fixture.elf,
                    probe: "cmsis-dap.cfg",
                    probeSerial: "ABC",
                    selectionIdentity: { vendorId: 1, productId: 2, serial: "ABC" },
                    transport: "swd",
                    adapterSpeedKhz: 4000,
                    assertCurrent() {}
                };
                const plan = {
                    chip: config.probeRsChip,
                    algorithm: "stm32f4xx_1024",
                    algorithmSha256: "a".repeat(64),
                    imageBytes: 16
                };
                let response = plan;
                let link = { uid: "1".repeat(24), speedKhz: 1000 };
                let exit;
                let confirmed = true;
                let stops = 0;
                let attachments = 0;
                const native = new NativeFlashService({
                    getConfig: () => config,
                    prepareConnection: async () => connection,
                    createProcess: () => ({
                        start: async () => {
                            if (response instanceof Error) throw response;
                            return response;
                        },
                        request: async (method) => {
                            if (method === "flash.attach") {
                                attachments++;
                                return link;
                            }
                            throw Object.assign(new Error("Reset failed"), { code: "PROBE_RS_FLASH_RESET_FAILED" });
                        },
                        stop: async () => {
                            stops++;
                            return confirmed;
                        },
                        exitPromise: new Promise((resolve) => {
                            exit = resolve;
                        })
                    })
                });
                const request = { cwd: fixture.temp, elf: fixture.elf, elfSha256: sha256 };
                for (const data of [
                    { chip: "" },
                    { algorithm: "invalid algorithm" },
                    { algorithm: "stm32f4xx_512" },
                    { algorithmSha256: "" },
                    { imageBytes: 0 },
                    { imageBytes: 1048577 }
                ]) {
                    response = { ...plan, ...data };
                    await assert.rejects(native.withPlan(request, assert.fail), { code: "PROBE_RS_PROTOCOL_ERROR" });
                }
                response = plan;
                link = { ...link, speedKhz: 50001 };
                await native.withPlan(request, async (_identity, attach) => {
                    await assert.rejects(attach(), { code: "PROBE_RS_PROTOCOL_ERROR" });
                    await assert.rejects(attach(), { code: "PROBE_RS_FLASH_REPLAY" });
                });
                link.speedKhz = 1000;
                const coordinator = new ProbeCoordinator();
                const lease = coordinator.acquire("download");
                confirmed = false;
                const pending = native
                    .withPlan(request, async (_identity, attach) => {
                        const attached = await attach();
                        await assert.rejects(attached.perform(false), {
                            code: "PROBE_RS_FLASH_RESET_FAILED",
                            details: { verifiedBytes: 16 }
                        });
                        assert.throws(() => attached.perform(false), { code: "PROBE_RS_FLASH_REPLAY" });
                    })
                    .finally(() => lease.release());
                await waitFor(() => stops === 8);
                assert.equal(coordinator.isActive("download"), true);
                exit();
                await pending;
                assert.equal(attachments, 2);
                assert.equal(coordinator.anyActive(), false);
            } finally {
                fixture.dispose();
            }
        }
    );

    await scenario("closing the shared download terminal cancels native Flash and awaits helper exit", async () => {
        const fixture = createFixture();
        try {
            fs.writeFileSync(fixture.elf, minimalElf());
            const coordinator = new ProbeCoordinator();
            const lease = coordinator.acquire("download");
            const chip = "STM32F407VG";
            const child = nativeSamplerFixture({
                exitOnStop: false,
                onRequest({ id, method }, respond) {
                    if (method === "flash.plan")
                        respond(id, {
                            chip,
                            algorithm: "stm32f4xx_1024",
                            algorithmSha256: "a".repeat(64),
                            imageBytes: 4
                        });
                    else if (method === "flash.attach") respond(id, { uid: "1".repeat(24), speedKhz: 1000 });
                    else assert.equal(method, "flash.program");
                    return false;
                }
            });
            let close;
            let forgotten = 0;
            const native = new NativeFlashService({
                getConfig: () => ({ backend: "probe-rs", probeRsChip: chip, transport: "swd" }),
                prepareConnection: async () => ({
                    chip,
                    transport: "swd",
                    nativeExecutable: "fake",
                    executableSha256: "b".repeat(64),
                    selectionIdentity: { vendorId: 1, productId: 2, serial: "ABC" },
                    assertCurrent() {}
                }),
                forgetFirmware: () => forgotten++,
                createProcess: (options, handlers) => new ProbeRsProcess(options, handlers, { spawn: child.spawn })
            });
            const vscode = {
                EventEmitter: class extends EventEmitter {
                    fire() {}
                },
                window: {
                    createTerminal({ pty }) {
                        close = pty.close;
                        return { show() {} };
                    }
                }
            };
            const flash = new FlashService({ acquireTerminal }, native);
            const download = flash
                .download(vscode, { backend: "probe-rs", elf: fixture.elf, onDownloaded: () => assert.fail() })
                .finally(() => lease.release());
            const failed = assert.rejects(download, {
                code: "PROBE_RS_FLASH_RESULT_UNKNOWN",
                details: { resultUnknown: true }
            });
            await waitFor(() => child.requests.some(({ method }) => method === "flash.program"));
            close();
            assert.equal(child.child.killed, true);
            assert.equal(coordinator.isActive("download"), true);
            child.close();
            await failed;
            assert.equal(forgotten, 1);
            assert.equal(coordinator.anyActive(), false);
        } finally {
            fixture.dispose();
        }
    });

    await scenario("Native download streams live progress and summary to the EmberProbe terminal", async () => {
        const fixture = createFixture();
        try {
            fs.writeFileSync(fixture.elf, minimalElf());
            const chunks = [];
            let shown = 0;
            const fakeVscode = { window: { createTerminal() {} } };
            const fakeRunner = {
                acquireTerminal() {
                    return {
                        created: true,
                        terminal: { show: () => shown++ },
                        writeEmitter: { fire: (chunk) => chunks.push(chunk) }
                    };
                },
                runOpenOcd: () => assert.fail("Native download must not call runOpenOcd")
            };
            let failPerform = false;
            const native = new NativeFlashService({
                getConfig: () => ({
                    backend: "probe-rs",
                    probeRsChip: "STM32H750VB",
                    probeRsTargetDescription: "",
                    transport: "swd"
                }),
                prepareConnection: async () => ({
                    chip: "STM32H750VB",
                    probe: "interface/stlink.cfg",
                    probeSerial: "ST1234",
                    nativeExecutable: fixture.elf,
                    executableSha256: "b".repeat(64),
                    selectionIdentity: { vendorId: 0x0483, productId: 0x3748, serial: "ST1234" },
                    adapterSpeedKhz: 8000,
                    transport: "swd",
                    assertCurrent() {}
                }),
                createProcess: (_options, handlers) => ({
                    async start() {
                        return {
                            chip: "STM32H750VB",
                            algorithm: "stm32h7x_2048",
                            algorithmSha256: "a".repeat(64),
                            imageBytes: 65536
                        };
                    },
                    async request(method) {
                        if (method === "flash.attach") return { uid: "2".repeat(24), speedKhz: 4000 };
                        handlers?.onFlashProgress?.({ phase: "erase", state: "start", done: 0, total: 131072 });
                        handlers?.onFlashProgress?.({
                            phase: "erase",
                            state: "done",
                            done: 131072,
                            total: 131072,
                            elapsedMs: 420
                        });
                        handlers?.onFlashProgress?.({ phase: "program", state: "start", done: 0, total: 65536 });
                        handlers?.onFlashProgress?.({ phase: "program", state: "progress", done: 32768, total: 65536 });
                        if (failPerform) throw new Error("SWD write timeout");
                        handlers?.onFlashProgress?.({
                            phase: "program",
                            state: "done",
                            done: 65536,
                            total: 65536,
                            elapsedMs: 800
                        });
                        handlers?.onFlashProgress?.({ phase: "verify", state: "start", done: 0, total: 65536 });
                        handlers?.onFlashProgress?.({
                            phase: "verify",
                            state: "done",
                            done: 65536,
                            total: 65536,
                            elapsedMs: 300
                        });
                        handlers?.onFlashProgress?.({ phase: "reset", state: "start" });
                        handlers?.onFlashProgress?.({ phase: "reset", state: "done" });
                        return {
                            verifiedBytes: 65536,
                            reset: true,
                            elapsedMs: 1600,
                            eraseMs: 420,
                            programMs: 800,
                            verifyMs: 300
                        };
                    },
                    async stop() {
                        return true;
                    }
                })
            });
            const flash = new FlashService(fakeRunner, native);
            const events = [];
            await flash.download(fakeVscode, { backend: "probe-rs", cwd: fixture.temp, elf: fixture.elf }, (event) =>
                events.push(event)
            );
            assert.equal(shown, 1);
            const output = chunks.join("");
            assert.ok(output.includes("EmberProbe 固件下载"));
            assert.ok(output.includes("STM32H750VB"));
            assert.ok(output.includes("4000 kHz"));
            assert.ok(output.includes("50%"));
            assert.ok(output.includes("固件下载并校验成功"));
            assert.ok(output.includes("KiB/s"));
            assert.deepStrictEqual(
                events.map((event) => event.key),
                [
                    "backend.flashWorking",
                    "run.flashClock",
                    "run.programStart",
                    "run.verifyStart",
                    "run.verifyOk",
                    "run.resetTarget",
                    "run.downloadSuccess"
                ]
            );
            chunks.length = 0;
            failPerform = true;
            await assert.rejects(
                flash.download(fakeVscode, { backend: "probe-rs", cwd: fixture.temp, elf: fixture.elf }),
                { code: "PROBE_RS_FLASH_RESULT_UNKNOWN" }
            );
            assert.ok(chunks.join("").includes("下载失败"));
            assert.ok(chunks.join("").includes("SWD write timeout"));
        } finally {
            fixture.dispose();
        }
    });

    await scenario(
        "Native Flash supports arbitrary probe-rs MCUs, custom target YAML and targets without UID",
        async () => {
            const fixture = createFixture();
            try {
                const customYaml = path.join(fixture.temp, "custom-target.yaml");
                fs.writeFileSync(customYaml, "name: Custom\n");
                const elfSha256 = "e".repeat(64);
                const planRequests = [];
                const native = new NativeFlashService({
                    getConfig: () => ({
                        backend: "probe-rs",
                        probeRsChip: "nRF52840_xxAA",
                        probeRsTargetDescription: customYaml,
                        transport: "swd"
                    }),
                    prepareConnection: async () => ({
                        chip: "nRF52840_xxAA",
                        targetDescription: customYaml,
                        probe: "cmsis-dap.cfg",
                        probeSerial: "DAP-9",
                        selectionIdentity: { vendorId: 0x0d28, productId: 0x0204, serial: "DAP-9" },
                        transport: "swd",
                        adapterSpeedKhz: 4000,
                        nativeExecutable: fixture.elf,
                        executableSha256: "f".repeat(64),
                        assertCurrent() {}
                    }),
                    createProcess: () => ({
                        async start(params, method) {
                            planRequests.push({ method, params });
                            return {
                                chip: "nRF52840_xxAA",
                                algorithm: "nrf52",
                                algorithmSha256: "a".repeat(64),
                                imageBytes: 16384
                            };
                        },
                        async request(method) {
                            if (method === "flash.attach") return { uid: null, speedKhz: 4000 };
                            return { verifiedBytes: 16384, reset: true };
                        },
                        async stop() {
                            return true;
                        }
                    })
                });
                const outcome = await native.withPlan(
                    { cwd: fixture.temp, elf: fixture.elf, elfSha256 },
                    async (identity, attach) => {
                        assert.strictEqual(identity.target, "nRF52840_xxAA");
                        assert.strictEqual(identity.native.algorithm, "nrf52");
                        assert.strictEqual(identity.native.targetDescription, customYaml);
                        const link = await attach();
                        assert.strictEqual("targetUid" in link.identity.native, false);
                        assert.strictEqual(link.identity.native.speedKhz, 4000);
                        return link.perform(false);
                    }
                );
                assert.strictEqual(planRequests.length, 1);
                assert.strictEqual(planRequests[0].method, "flash.plan");
                assert.strictEqual(planRequests[0].params.chip, "nRF52840_xxAA");
                assert.strictEqual(planRequests[0].params.targetDescription, customYaml);
                assert.strictEqual(outcome.verifiedBytes, 16384);
                assert.strictEqual(outcome.reset, true);
            } finally {
                fixture.dispose();
            }
        }
    );

    await scenario(
        "Native Flash supports 24h workspace trust for generic targets without UID and rechecks link speed",
        async () => {
            const fixture = createFixture();
            try {
                fs.writeFileSync(fixture.elf, minimalElf());
                const original = await inspectElf(fixture.elf);
                const customYaml = path.join(fixture.temp, "custom-target.yaml");
                fs.writeFileSync(customYaml, "name: Custom\n");
                let speedKhz = 8000;
                const config = {
                    backend: "probe-rs",
                    probeRsChip: "nRF52840_xxAA",
                    probeRsTargetDescription: customYaml,
                    transport: "swd",
                    debugger: "board/custom_board.cfg",
                    adapterSpeedKhz: 0
                };
                const selectedProbe = {
                    source: "user",
                    probe: "board/custom_board.cfg",
                    family: "stlink",
                    probeSerial: "ST-77",
                    deviceId: "stlink-1"
                };
                const connection = {
                    chip: config.probeRsChip,
                    targetDescription: customYaml,
                    nativeExecutable: fixture.elf,
                    probe: config.debugger,
                    probeSerial: "ST-77",
                    selectionIdentity: {
                        kind: "usb",
                        family: "stlink",
                        vendorId: 0x0483,
                        productId: 0x3748,
                        serial: "ST-77"
                    },
                    transport: "swd",
                    adapterSpeedKhz: 8000,
                    assertCurrent() {}
                };
                const commands = [];
                const native = new NativeFlashService({
                    getConfig: () => config,
                    prepareConnection: async () => connection,
                    createProcess: () => ({
                        async start(_params, method) {
                            assert.strictEqual(method, "flash.plan");
                            return {
                                chip: config.probeRsChip,
                                algorithm: "nrf52",
                                algorithmSha256: "c".repeat(64),
                                imageBytes: 16
                            };
                        },
                        async request(method) {
                            commands.push(method);
                            if (method === "flash.attach") return { uid: null, speedKhz };
                            return { verifiedBytes: 16, reset: true };
                        },
                        async stop() {
                            return true;
                        }
                    })
                });
                const storage = new Map();
                const auth = new FlashAuthorization({
                    storage: {
                        get: (key) => storage.get(key),
                        update: async (key, value) => storage.set(key, value)
                    }
                });
                const agent = new AgentFlashService({
                    getConfig: () => config,
                    getSelectedProbe: () => selectedProbe,
                    cwd: () => fixture.temp,
                    nativeFlash: native,
                    coordinator: new ProbeCoordinator(),
                    authorization: auth,
                    isDebugActive: () => false
                });
                const input = { elf: original.path, elfSha256: original.sha256, adapterSpeedKhz: 8000 };
                // Non-standard OpenOCD interface script resolves ST-Link 8000 kHz via selectedProbe.family.
                const planned = await agent.authorize(input);
                assert.strictEqual(planned.confirmationRequired, true);
                assert.deepStrictEqual(planned.choices, ["once", "workspace", "deny"]);
                assert.strictEqual(planned.adapterSpeedKhz, 8000);
                // Pre-attach plan without speedKhz still cannot be remembered directly.
                await assert.rejects(auth.remember(planned), { code: "FLASH_CONFIRMATION_INVALID" });
                const first = await agent.execute({
                    ...input,
                    confirmationId: planned.confirmationId,
                    remember: true
                });
                assert.strictEqual(first.verified, true);
                assert.strictEqual(first.permissionWarning, undefined);
                assert.strictEqual(first.permission.trusted, true);
                assert.deepStrictEqual(commands.splice(0), ["flash.attach", "flash.program"]);
                assert.strictEqual((await agent.authorize(input)).mode, "workspace");
                const second = await agent.execute(input);
                assert.strictEqual(second.verified, true);
                assert.strictEqual(second.permission.mode, "workspace");
                assert.deepStrictEqual(commands.splice(0), ["flash.attach", "flash.program"]);
                // Changed post-attach speed invalidates the remembered grant on generic targets too.
                speedKhz = 2000;
                await assert.rejects(agent.execute(input), { code: "FLASH_CONFIRMATION_REQUIRED" });
                assert.deepStrictEqual(commands.splice(0), ["flash.attach"]);
                // Even without getSelectedProbe, omitting explicit speed still resolves against device.family.
                const agentWithoutSelection = new AgentFlashService({
                    getConfig: () => config,
                    cwd: () => fixture.temp,
                    nativeFlash: native,
                    coordinator: new ProbeCoordinator(),
                    authorization: auth,
                    isDebugActive: () => false
                });
                const fallbackPlan = await agentWithoutSelection.authorize({
                    elf: original.path,
                    elfSha256: original.sha256
                });
                assert.strictEqual(fallbackPlan.confirmationRequired, true);
                // Changing adapterSpeedKhz during preparation is still rejected.
                const origPrepare = native.prepareConnection;
                native.prepareConnection = async (...args) => {
                    config.adapterSpeedKhz = 1000;
                    return origPrepare(...args);
                };
                await assert.rejects(
                    agentWithoutSelection.authorize({ elf: original.path, elfSha256: original.sha256 }),
                    { code: "PROBE_CONFIGURATION_CHANGED" }
                );
            } finally {
                fixture.dispose();
            }
        }
    );
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
