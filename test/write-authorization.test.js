"use strict";
const assert = require("assert");
const { WriteAuthorization, fingerprintWritePlan } = require("../src/writeAuthorization");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { scenario } = require("./helpers/scenario");
const { WriteExecution } = require("../src/services/writeExecution");
const { normalizeConnectionIdentity } = require("../src/backends/contract");

function makePlan(overrides = {}) {
    return {
        elfResult: { elf: { path: "firmware.elf", sha256: overrides.sha256 || "abc123" } },
        connection: overrides.connection || {
            probe: "jlink.cfg",
            target: "stm32f1x.cfg",
            transport: "swd",
            probeSerial: "1234"
        },
        items: [
            {
                name: "kp",
                address: 0x20000000,
                type: "f32",
                bytes: overrides.bytes || [0, 0, 0, 63],
                value: overrides.value ?? 0.5
            }
        ]
    };
}

(async () => {
    const values = new Map();
    const storage = {
        get: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
        update: async (key, value) => values.set(key, value)
    };
    let now = 1000;
    let nextId = 0;
    const auth = new WriteAuthorization(storage, {
        now: () => now,
        createId: () => `confirm-${++nextId}`,
        ttlMs: 5000
    });
    const plan = makePlan();

    await scenario(
        "Backend writes bind the endpoint, device, target and managed DAP connection to the same plan",
        async () => {
            const backend = {
                id: "wifi",
                isConnectionCurrent: () => true,
                connectionIdentity: normalizeConnectionIdentity
            };
            let writes = 0;
            const session = {
                options: { backendId: backend.id, target: "chip", endpoint: "tcp:lab:3333", transportKind: "tcp" },
                writeAndVerify: async (items) => {
                    writes++;
                    return { before: [], after: items };
                }
            };
            const host = {
                _backendRouter: { getBackend: () => backend },
                _debugBridge: {},
                debugLaunch: {},
                _sampling: { running: true, session }
            };
            const execution = new WriteExecution(host, {});
            const target = makePlan({ connection: await execution.prepareConnection() });
            assert.strictEqual(target.connection.anonymous, true);
            const grants = new WriteAuthorization(storage, { fullAccess: () => true });
            assert.deepStrictEqual(
                grants.authorize(makePlan({ connection: { ...session.options, anonymous: false } })).response.choices,
                ["once"]
            );
            const usb = { backendId: "usb-backend", transportKind: "usb", target: "chip", probe: "probe.cfg" };
            assert.throws(() => grants.authorize(makePlan({ connection: usb })), { code: "PROBE_IDENTITY_UNVERIFIED" });
            const attachedUsbPlan = makePlan({ connection: { ...usb, attachmentId: "this-attachment" } });
            assert.deepStrictEqual(grants.authorize(attachedUsbPlan), {
                authorized: true,
                mode: "full",
                remember: false
            });
            assert.throws(() => grants.authorize(attachedUsbPlan, { remember: true }), {
                code: "WRITE_CONFIRMATION_INVALID"
            });
            const nonFullGrants = new WriteAuthorization(storage, { fullAccess: () => false });
            assert.deepStrictEqual(nonFullGrants.authorize(attachedUsbPlan).response.choices, ["once"]);
            const request = grants.authorize(target).response;
            assert.deepStrictEqual(request.choices, ["once"]);
            assert.deepStrictEqual(request.connection, target.connection);
            assert.throws(() => grants.authorize(target, { remember: true, confirmationId: request.confirmationId }), {
                code: "WRITE_CONFIRMATION_INVALID"
            });
            assert.strictEqual(grants.authorize(target, { confirmationId: request.confirmationId }).authorized, true);
            assert.strictEqual((await execution.execute(session, "active-sampling", target)).results[0].verified, true);
            for (const [field, value] of [
                ["endpoint", "tcp:other:3333"],
                ["target", "other"],
                ["deviceId", "board"]
            ]) {
                const original = session.options[field];
                session.options[field] = value;
                await assert.rejects(execution.execute(session, "active-sampling", target), {
                    code: "WRITE_CONNECTION_CHANGED"
                });
                session.options[field] = original;
            }
            assert.strictEqual(writes, 1);
            session.capabilities = { write: false };
            await assert.rejects(execution.execute(session, "active-sampling", target), {
                code: "BACKEND_UNSUPPORTED"
            });
            assert.strictEqual(writes, 1);
            delete session.capabilities;
            host._sampling.running = false;
            host._backendRouter.activeBackend = () => backend;
            let temporarySessions = 0;
            host._agentOps = {
                withProbe: (callback) => {
                    temporarySessions++;
                    return callback({ session });
                }
            };
            host._elfService = { ready: async () => {} };
            host.readElfSymbols = () => target.elfResult;
            host._writeAuthorization = grants;
            assert.strictEqual((await execution.agentPermission({ action: "status" })).trusted, false);
            assert.strictEqual(temporarySessions, 0);
            assert.deepStrictEqual(await execution.prepareConnection(), target.connection);
            assert.strictEqual(temporarySessions, 1);
            const id = grants.authorize(target).response.confirmationId;
            session.options.endpoint = "tcp:other:3333";
            const changed = makePlan({ connection: execution.sessionConnection(session) });
            assert.throws(() => grants.authorize(changed, { confirmationId: id }), {
                code: "WRITE_CONFIRMATION_INVALID"
            });
            host.debugLaunch.managedServer = session;
            assert.deepStrictEqual(execution.sessionConnection(host._debugBridge), changed.connection);
            host.debugLaunch.managedGroup = {};
            host._debugBridge.activeSession = { id: "core1" };
            assert.deepStrictEqual(
                execution.sessionConnection(host._debugBridge).selectionIdentity,
                changed.connection
            );
        }
    );

    const requested = auth.authorize(plan);
    assert.strictEqual(requested.authorized, false);
    assert.strictEqual(requested.response.confirmationRequired, true);
    assert.strictEqual(requested.response.confirmationId, "confirm-1");
    assert.strictEqual(requested.response.items[0].name, "kp");
    assert.strictEqual(requested.response.items[0].address, "0x20000000");

    const once = auth.authorize(plan, { confirmationId: "confirm-1" });
    assert.deepStrictEqual(once, { authorized: true, mode: "once", remember: false });
    assert.throws(
        () => auth.authorize(plan, { confirmationId: "confirm-1" }),
        (error) => error.code === "WRITE_CONFIRMATION_INVALID"
    );

    const changedElf = auth.authorize(plan).response.confirmationId;
    assert.throws(
        () => auth.authorize(makePlan({ sha256: "different" }), { confirmationId: changedElf }),
        (error) => error.code === "ELF_CHANGED_DURING_WRITE_CONFIRMATION"
    );
    const changedValue = auth.authorize(plan).response.confirmationId;
    const changedProbe = auth.authorize(plan).response.confirmationId;
    assert.throws(
        () =>
            auth.authorize(makePlan({ connection: { ...plan.connection, probeSerial: "5678" } }), {
                confirmationId: changedProbe
            }),
        { code: "WRITE_CONFIRMATION_INVALID" }
    );
    assert.throws(
        () => auth.authorize(makePlan({ bytes: [0, 0, 128, 63], value: 1 }), { confirmationId: changedValue }),
        (error) => error.code === "WRITE_CONFIRMATION_INVALID"
    );
    const core0 = makePlan({ connection: { ...plan.connection, numberOfProcessors: 2, targetProcessor: 0 } });
    const core1 = makePlan({ connection: { ...core0.connection, targetProcessor: 1 } });
    const changedCore = auth.authorize(core0).response.confirmationId;
    assert.notStrictEqual(fingerprintWritePlan(core0), fingerprintWritePlan(core1));
    assert.throws(() => auth.authorize(core1, { confirmationId: changedCore }), { code: "WRITE_CONFIRMATION_INVALID" });

    const native = makePlan({
        connection: { kind: "probe-rs", probe: "usb-probe", target: "registered-chip", sessionId: "first" }
    });
    const reconnected = makePlan({ connection: { ...native.connection, sessionId: "second" } });
    const nativeConfirmation = auth.authorize(native).response.confirmationId;
    assert.notStrictEqual(fingerprintWritePlan(native), fingerprintWritePlan(reconnected));
    assert.throws(() => auth.authorize(reconnected, { confirmationId: nativeConfirmation }), {
        code: "WRITE_CONFIRMATION_INVALID"
    });

    const expired = auth.authorize(plan).response.confirmationId;
    now += 5001;
    assert.throws(
        () => auth.authorize(plan, { confirmationId: expired }),
        (error) => error.code === "WRITE_CONFIRMATION_INVALID"
    );

    const rememberedId = auth.authorize(plan).response.confirmationId;
    const remembered = auth.authorize(plan, { confirmationId: rememberedId, remember: true });
    assert.deepStrictEqual(remembered, { authorized: true, mode: "workspace", remember: true });
    await auth.trustWorkspace(plan);
    const trustedStatus = auth.status(plan);
    assert.strictEqual(trustedStatus.trusted, true);
    assert.strictEqual(trustedStatus.scope, "workspace");
    assert.ok(trustedStatus.trustedExpiresAt, "trusted status must expose the expiry timestamp");
    assert.deepStrictEqual(auth.authorize(makePlan({ bytes: [1, 2, 3, 4] })), {
        authorized: true,
        mode: "workspace",
        remember: false
    });

    assert.strictEqual(auth.authorize(makePlan({ sha256: "changed" })).authorized, false);
    assert.strictEqual(auth.status(makePlan({ sha256: "changed" })).trusted, false);
    assert.strictEqual(auth.status().trusted, false, "status without current ELF must not claim trust");
    assert.strictEqual(auth.isTrusted(makePlan({ connection: { ...plan.connection, probeSerial: "5678" } })), false);
    assert.strictEqual(auth.isTrusted({ elfResult: { elf: {} } }), false);
    await assert.rejects(() => auth.trustWorkspace({}), { code: "WRITE_CONFIRMATION_INVALID" });
    const savedTrust = values.get("agent.writeTrusted");
    assert.strictEqual(savedTrust.elfSha256, plan.elfResult.elf.sha256);
    await storage.update("agent.writeTrusted", now);
    assert.strictEqual(auth.authorize(plan).authorized, false, "legacy timestamp must require confirmation");
    await storage.update("agent.writeTrusted", { ...savedTrust, trustedAt: now + 1 });
    assert.strictEqual(auth.isTrusted(plan), false, "future timestamps must not extend trust");
    await storage.update("agent.writeTrusted", savedTrust);

    // Workspace trust expires after 24 hours and needs the two-stage confirmation again
    now += 24 * 60 * 60 * 1000 + 1;
    assert.strictEqual(auth.isTrusted(plan), false);
    assert.strictEqual(auth.authorize(plan).authorized, false);

    // Boolean true values stored by older versions count as untrusted, forcing reconfirmation after the upgrade
    await auth.trustWorkspace(plan);
    now -= 24 * 60 * 60 * 1000;
    await storage.update("agent.writeTrusted", true);
    assert.strictEqual(auth.isTrusted(plan), false);
    assert.strictEqual(auth.authorize(plan).authorized, false);

    await auth.reset();
    assert.deepStrictEqual(auth.status(plan), { trusted: false, scope: "workspace" });
    assert.strictEqual(auth.authorize(plan).authorized, false);

    assert.strictEqual(fingerprintWritePlan(plan), fingerprintWritePlan(makePlan()));
    assert.notStrictEqual(fingerprintWritePlan(plan), fingerprintWritePlan(makePlan({ bytes: [1, 2, 3, 4] })));

    await scenario(
        "probe-rs 24h workspace trust survives sampling restarts while one-time confirmations stay session-bound",
        async () => {
            const localValues = new Map();
            const localStorage = {
                get: (key, fallback) => (localValues.has(key) ? localValues.get(key) : fallback),
                update: async (key, value) => localValues.set(key, value)
            };
            const nativeAuth = new WriteAuthorization(localStorage, { now: () => now });
            const sessionConn = (overrides = {}) => ({
                backendId: "probe-rs",
                nativeConnectionId: overrides.sessionId ?? "session-1",
                native: {
                    vendorId: 0x0483,
                    productId: 0x3748,
                    serial: overrides.serial ?? "ST-1",
                    chip: overrides.chip ?? "STM32H750VB",
                    protocol: overrides.protocol ?? "swd",
                    speedKhz: overrides.speedKhz ?? 4000,
                    targetDescription: overrides.targetDescription ?? null
                }
            });
            const plan1 = makePlan({ connection: sessionConn({ sessionId: "session-1" }) });
            const plan2 = makePlan({ connection: sessionConn({ sessionId: "session-2" }) });
            // Missing probe/target fails closed even if sessionId is present.
            assert.throws(
                () => nativeAuth.authorize(makePlan({ connection: { kind: "probe-rs", sessionId: "only-id" } })),
                { code: "WRITE_CONNECTION_REQUIRED" }
            );
            const pending = nativeAuth.authorize(plan1);
            assert.strictEqual(pending.authorized, false);
            assert.deepStrictEqual(pending.response.choices, ["once", "workspace"]);
            // Pending one-time confirmation stays bound to the originating session.
            assert.throws(() => nativeAuth.authorize(plan2, { confirmationId: pending.response.confirmationId }), {
                code: "WRITE_CONFIRMATION_INVALID"
            });
            const secondRequest = nativeAuth.authorize(plan1);
            const approved = nativeAuth.authorize(plan1, {
                confirmationId: secondRequest.response.confirmationId,
                remember: true
            });
            assert.strictEqual(approved.authorized, true);
            await nativeAuth.trustWorkspace(plan1);
            // Restarted probe-rs session with the same physical probe/chip/config reuses 24h trust.
            assert.strictEqual(nativeAuth.isTrusted(plan2), true);
            assert.deepStrictEqual(nativeAuth.authorize(plan2), {
                authorized: true,
                mode: "workspace",
                remember: false
            });
            for (const changed of [
                { serial: "ST-2" },
                { chip: "STM32F407VG" },
                { protocol: "jtag" },
                { speedKhz: 1000 },
                { targetDescription: "custom.yaml" }
            ]) {
                assert.strictEqual(
                    nativeAuth.isTrusted(makePlan({ connection: sessionConn({ sessionId: "session-3", ...changed }) })),
                    false
                );
            }
        }
    );

    const flash = new FlashAuthorization({ createId: () => "flash-confirm", now: () => now });
    const flashPlan = {
        elf: { path: "firmware.elf", sha256: "abc123" },
        target: "stm32f4x.cfg",
        probe: "cmsis-dap.cfg",
        openocd: "/tools/openocd"
    };
    const flashRequest = flash.authorize(flashPlan);
    assert.strictEqual(flashRequest.confirmationRequired, true);
    assert.strictEqual(flashRequest.confirmationId, "flash-confirm");
    assert.strictEqual(flash.authorize(flashPlan, "flash-confirm").authorized, true);
    const changedFlash = flash.authorize(flashPlan).confirmationId;
    assert.throws(
        () => flash.authorize({ ...flashPlan, target: "nrf52.cfg" }, changedFlash),
        (error) => error.code === "FLASH_CONFIRMATION_INVALID"
    );
    console.log("Write authorization tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
