"use strict";

const assert = require("assert");
const { loadProvider } = require("./helpers/load-provider");
const { WriteAuthorization } = require("../src/writeAuthorization");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { scenario } = require("./helpers/scenario");

(async () => {
    const state = new Map();
    const Provider = loadProvider({
        window: { showWarningMessage: () => assert.fail("Agent writes must not open an operation approval dialog") }
    });
    const provider = Object.create(Provider.prototype);
    let writes = 0;
    let starts = 0;
    const connection = {
        kind: "openocd",
        probe: "jlink.cfg",
        target: "stm32h7x.cfg",
        transport: "swd",
        probeSerial: "1234"
    };
    let currentConnection = connection;
    Object.assign(provider, {
        _debugBridge: { agentStatus: () => ({ state: "none" }) },
        _probeConnectionService: { assertCurrent() {} },
        _writeAuthorization: new WriteAuthorization({
            get: (key) => state.get(key),
            update: async (key, value) => state.set(key, value)
        }),
        readElfSymbols: () => ({
            elf: { path: "firmware.elf", sha256: "firmware" },
            symbols: [{ name: "word", address: 0x20000000, size: 4, watchType: "u32", hasDwarfWriteType: true }],
            memory: { sections: [{ addr: 0x20000000, size: 0x1000, flags: 3 }] }
        })
    });
    Object.assign(provider._agentOps, {
        withProbe: (handler) =>
            handler({
                session: { options: currentConnection },
                source: "test",
                ensureStarted: () => starts++
            })
    });
    Object.assign(provider._writes, {
        prepareConnection: async () => currentConnection,
        execute: async () => {
            writes++;
            return { results: [{ verified: true }] };
        }
    });
    Object.assign(provider._elfView, { prepareLayouts: async () => {} });
    const values = [{ name: "word", value: 32 }];
    const plan = await provider._writes.writeAgentVariables({ values });
    assert(plan.confirmationRequired);
    assert.strictEqual(starts, 0, "a deferred OpenOCD connection is not started for the confirmation preview");
    assert.strictEqual(writes, 0);
    await assert.rejects(provider._writes.writeAgentVariables({ values, confirmationId: "unknown" }), {
        code: "WRITE_CONFIRMATION_INVALID"
    });
    await assert.rejects(
        provider._writes.writeAgentVariables({
            values: [{ name: "word", value: 33 }],
            confirmationId: plan.confirmationId
        }),
        { code: "WRITE_CONFIRMATION_INVALID" }
    );
    assert.strictEqual(writes, 0);
    const once = await provider._writes.writeAgentVariables({ values });
    const result = await provider._writes.writeAgentVariables({ values, confirmationId: once.confirmationId });
    assert(result.results[0].verified);
    assert.strictEqual(result.permission.mode, "once");
    assert.strictEqual(result.permission.trusted, false);
    await assert.rejects(provider._writes.writeAgentVariables({ values, confirmationId: once.confirmationId }), {
        code: "WRITE_CONFIRMATION_INVALID"
    });
    const remembered = await provider._writes.writeAgentVariables({ values });
    await provider._writes.writeAgentVariables({ values, confirmationId: remembered.confirmationId, remember: true });
    const trusted = await provider._writes.writeAgentVariables({ values: [{ name: "word", value: 34 }] });
    assert.strictEqual(trusted.permission.trusted, true);
    assert.strictEqual(trusted.firmwareConsistency.status, "unknown");
    assert.strictEqual(writes, 3);
    // A rebuilt ELF that was not flashed disables remembered trust and warns in the plan.
    const { FirmwareRecord } = require("../src/services/firmwareRecord");
    provider._firmwareRecord = new FirmwareRecord({
        get: (key) => state.get(key),
        update: async (key, value) => state.set(key, value)
    });
    await provider._firmwareRecord.record({ elf: "firmware.elf", sha256: "a".repeat(64) });
    const mismatched = await provider._writes.writeAgentVariables({ values });
    assert(mismatched.confirmationRequired, "remembered trust must not apply to a mismatched firmware");
    assert.strictEqual(mismatched.firmwareConsistency.status, "mismatch");
    assert.strictEqual(mismatched.warnings[0].code, "ELF_TARGET_MISMATCH");
    assert.strictEqual(writes, 3);
    delete provider._firmwareRecord;
    await provider._writeAuthorization.reset();
    assert((await provider._writes.writeAgentVariables({ values })).confirmationRequired);
    assert.strictEqual(writes, 3);

    await scenario(
        "Full access skips Agent write prompts and revokes without bypassing firmware or probe guards",
        async () => {
            let fullAccess = true;
            provider._writeAuthorization.fullAccess = () => fullAccess;
            const allowed = await provider._writes.writeAgentVariables({ values });
            assert.strictEqual(allowed.permission.mode, "full");
            assert.strictEqual(writes, 4);
            // Use a real recorded identity to keep the mismatch check independent of storage representation.
            provider._firmwareRecord = new FirmwareRecord({
                get: (key) => state.get(key),
                update: async (key, value) => state.set(key, value)
            });
            await provider._firmwareRecord.record({ elf: "firmware.elf", sha256: "a".repeat(64) });
            assert.strictEqual((await provider._writes.writeAgentVariables({ values })).confirmationRequired, true);
            assert.strictEqual(writes, 4);
            delete provider._firmwareRecord;
            currentConnection = {
                ...connection,
                probeSerial: "",
                selectionIdentity: { kind: "usb", anonymous: true, attachmentId: "attachment-1" }
            };
            const verifiedAnonymous = await provider._writes.writeAgentVariables({ values });
            assert.strictEqual(verifiedAnonymous.permission.mode, "full");
            assert.strictEqual(writes, 5);
            await assert.rejects(provider._writes.writeAgentVariables({ values, remember: true }), {
                code: "WRITE_CONFIRMATION_INVALID"
            });
            currentConnection = {
                ...connection,
                probeSerial: "",
                selectionIdentity: { kind: "usb", anonymous: true }
            };
            await assert.rejects(provider._writes.writeAgentVariables({ values }), {
                code: "PROBE_IDENTITY_UNVERIFIED"
            });
            assert.strictEqual(writes, 5);
            currentConnection = connection;
            fullAccess = false;
            assert.strictEqual((await provider._writes.writeAgentVariables({ values })).confirmationRequired, true);
        }
    );

    const flash = new FlashAuthorization();
    const image = { elf: { path: "firmware.elf", sha256: "firmware" }, ...connection };
    const verify = flash.authorize({ ...image, operation: "flash.verify" });
    assert.match(verify.question, /halts/);
    assert.throws(() => flash.authorize(image, verify.confirmationId), { code: "FLASH_CONFIRMATION_INVALID" });
    const program = flash.authorize(image);
    assert.throws(() => flash.authorize({ ...image, operation: "flash.verify" }, program.confirmationId), {
        code: "FLASH_CONFIRMATION_INVALID"
    });
    assert.throws(() => flash.authorize({ ...image, operation: "invalid" }), { code: "FLASH_CONFIRMATION_INVALID" });
    const fresh = flash.authorize({ ...image, operation: "flash.verify" });
    assert(flash.authorize({ ...image, operation: "flash.verify" }, fresh.confirmationId).authorized);
    assert.throws(() => flash.authorize({ ...image, operation: "flash.verify" }, fresh.confirmationId), {
        code: "FLASH_CONFIRMATION_INVALID"
    });
    scenario("Full Flash access covers programming and verification but retains identity validation", () => {
        let fullAccess = true;
        const auth = new FlashAuthorization({ fullAccess: () => fullAccess });
        for (const operation of ["flash.execute", "flash.verify"])
            assert.strictEqual(auth.authorize({ ...image, operation }).mode, "full");
        const anonymousAttached = {
            ...image,
            probeSerial: "",
            selectionIdentity: { kind: "usb", anonymous: true, attachmentId: "attachment-1" }
        };
        assert.strictEqual(auth.authorize(anonymousAttached).mode, "full");
        assert.strictEqual(auth.canRemember(anonymousAttached), false);
        assert.throws(() => auth.authorize({ ...image, selectionIdentity: { kind: "usb", anonymous: true } }), {
            code: "PROBE_IDENTITY_UNVERIFIED"
        });
        assert.throws(() => auth.authorize({ ...image, operation: "invalid" }), { code: "FLASH_CONFIRMATION_INVALID" });
        fullAccess = false;
        assert.strictEqual(auth.authorize(image).confirmationRequired, true);
    });
    console.log("Agent conversation confirmation, explicit remembered permission and operation binding passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
