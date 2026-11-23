"use strict";

const { scenario } = require("./helpers/scenario");
const { waitFor } = require("./helpers/wait");

const assert = require("assert");
const { FlashService } = require("../src/services/flashService");
const { NativeFlashService } = require("../src/services/nativeFlashService");
const { AgentFlashService } = require("../src/services/agentFlashService");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { inspectElf } = require("../skills/_emberprobe/elf-file");
const fs = require("fs");
const { minimalElf } = require("./helpers/elf-fixture");
const { normalizeFileIdentity } = require("../skills/_emberprobe/file-identity");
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
                    adapterSpeedKhz: 1000,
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
                                speedKhz: 1000,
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
                    adapterSpeedKhz: 1000,
                    assertCurrent() {}
                };
                const plan = {
                    chip: config.probeRsChip,
                    algorithm: "stm32f4",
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
                    { algorithmSha256: "" },
                    { imageBytes: 0 },
                    { imageBytes: 1048577 }
                ]) {
                    response = { ...plan, ...data };
                    await assert.rejects(native.withPlan(request, assert.fail), { code: "PROBE_RS_PROTOCOL_ERROR" });
                }
                response = Object.assign(new Error("First request must initialize"), {
                    code: "PROBE_RS_CONNECTION_FAILED"
                });
                await assert.rejects(native.withPlan(request, assert.fail), { code: "PROBE_RS_FLASH_HELPER_OLD" });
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
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
