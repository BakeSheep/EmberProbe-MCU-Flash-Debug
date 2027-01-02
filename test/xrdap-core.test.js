"use strict";

const assert = require("node:assert/strict");
const { XrDapSamplingSession } = require("../src/xrdapSession");
const { FakeClock } = require("./helpers/fake-clock");
const { fakeXrDap } = require("./helpers/fake-xrdap");
const { loadModule } = require("./helpers/load-module");
const { scenario } = require("./helpers/scenario");
const { ChipInfoService } = require("../src/services/chipInfoService");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { getXrDapNative } = require("../src/xrdapNative");

function coreFixture({ halted: initiallyHalted = false, features = 0x7f } = {}) {
    const clock = new FakeClock();
    const device = fakeXrDap({ features });
    const { probe, word, get } = device;
    let halted = initiallyHalted;
    let reset = false;
    let pcFailure = false;
    const core = {
        dhcsr: 0xe000edf0,
        dcrsr: 0xe000edf4,
        dcrdr: 0xe000edf8,
        demcr: 0xe000edfc,
        aircr: 0xe000ed0c,
        cpuid: 0xe000ed00,
        cfsr: 0xe000ed28
    };
    word(core.cpuid, 0x410fc241);
    word(core.cfsr, 0x200);
    word(core.demcr, 0x80001);
    word(core.aircr, 0x300);
    word(0xe0042000, 0x10016413);
    word(0x1fff7a10, 0x1101);
    word(0x1fff7a14, 0x2202);
    word(0x1fff7a18, 0x3303);
    word(0x1fff7a22, 1024);
    const read = probe.readStatic;
    probe.readStatic = async (handle, items) => {
        if (items.some(({ addr }) => addr === core.dhcsr)) {
            word(core.dhcsr, (1 << 16) | (halted ? 1 << 17 : 0) | (reset ? 1 << 25 : 0));
            reset = false;
        }
        const results = await read(handle, items);
        if (pcFailure && items.some(({ addr }) => addr === core.dcrdr)) return [{ status: 1 }];
        return results;
    };
    const write = probe.writeStatic;
    probe.writeStatic = async (handle, items) => {
        for (const { addr, bytes } of items) {
            if (addr === core.dhcsr) halted = (bytes.readUInt32LE(0) & 2) !== 0;
            if (addr === core.dcrsr) {
                assert.equal(halted, true);
                const selectors = { 13: 0x20001000, 14: 0x08000201, 15: 0x08000100, 16: 0x01000000, 20: 0x10001 };
                word(core.dcrdr, selectors[bytes.readUInt32LE(0)] || 0);
            }
            if (addr === core.aircr) {
                assert.equal(bytes.readUInt32LE(0), 0x05fa0304);
                assert.equal(get(core.demcr, 4).readUInt32LE(0) & 1, 0);
                halted = false;
                reset = true;
                await write(handle, items);
                throw Object.assign(new Error("No acknowledgment during reset"), { code: "XRDAP_TIMEOUT" });
            }
        }
        return write(handle, items);
    };
    const session = new XrDapSamplingSession({ native: probe, clock, xrdapMemoryAp: 2, target: "stm32f4x.cfg" });
    return { session, device, clock, core, halted: () => halted, failCoreRead: () => (pcFailure = true) };
}

async function testCoreControl() {
    const { session, device, core } = coreFixture();
    await session.start();
    const info = await session.readChipInfo();
    assert.equal(info.probeName, "XR-DAP");
    assert.equal(info.core, "Cortex-M4");
    assert.equal(info.targetState, "running");
    assert.equal(device.writeBatches.length, 0);
    assert.equal((await session.controlTarget("pause")).state, "halted");
    const snapshot = await session.readChipInfo();
    assert.equal(snapshot.pc, "0x08000100");
    assert.equal(snapshot.sp, "0x20001000");
    assert.equal(snapshot.lr, "0x08000201");
    const count = device.writeBatches.length;
    await assert.rejects(session.controlTarget("pause"), { code: "CHIP_CONTROL_FAILED" });
    assert.equal(device.writeBatches.length, count);
    assert.equal((await session.controlTarget("continue")).state, "running");
    assert.equal((await session.controlTarget("reset")).state, "running");
    assert.equal(device.get(core.demcr, 4).readUInt32LE(0), 0x80001);
    assert.equal(device.writeBatches.flat().filter(({ addr }) => addr === core.aircr).length, 1);
    assert.ok(device.writeBatches.flat().every(({ ap }) => ap === 2));
    assert.equal(await session.stop(), true);
}

async function testFaultSnapshotAndResume() {
    const { session, device, clock, halted } = coreFixture();
    await session.start();
    const reading = session.readFaultInfo();
    for (let round = 0; round < 40; round++) await clock.advance(5);
    const result = await reading;
    assert.equal(result.values.cfsr, 0x200);
    assert.equal(result.pc, "0x08000100");
    assert.equal(result.primask, "0x00000001");
    assert.equal(result.pcSamples.length, 4);
    assert.equal(halted(), false);
    assert.ok(device.writeBatches.flat().every(({ ap }) => ap === 2));
    await session.stop();

    const failed = coreFixture();
    await failed.session.start();
    failed.failCoreRead();
    await assert.rejects(failed.session.readFaultInfo(), { code: "XRDAP_ITEM" });
    assert.equal(failed.halted(), false, "the scan resumes a core it halted even when transfer fails");
    await failed.session.stop();

    const readOnly = coreFixture({ features: 1, halted: true });
    await readOnly.session.start();
    const registers = await readOnly.session.readFaultInfo();
    assert.equal(registers.values.cfsr, 0x200);
    assert.equal(registers.pc, "");
    assert.equal(readOnly.device.writeBatches.length, 0);
    assert.equal(readOnly.halted(), true);
    await readOnly.session.stop();
}

async function testChipServiceBinding() {
    const { device, clock } = coreFixture();
    const coordinator = new ProbeCoordinator();
    const actualNative = getXrDapNative();
    const available = actualNative.available;
    const { withXrDapTarget } = loadModule("src/services/xrdapTargetSession.js", {
        "../xrdapSession": {
            XrDapSamplingSession: class extends XrDapSamplingSession {
                constructor(options, handlers) {
                    assert.equal(coordinator.isActive("chipInfo"), true);
                    super({ ...options, native: device.probe, clock }, handlers);
                }
            }
        }
    });
    const cfg = { get: (_key, fallback) => fallback };
    const probes = {
        runOpenOcd: async () => ({ exitCode: 0, openocdTail: ["EP_XRDAP_AP=2"] }),
        assertCurrent: () => assert.equal(coordinator.isActive("chipInfo"), true)
    };
    const probe = "cmsis-dap.cfg";
    const target = "stm32f4x.cfg";
    const svc = new ChipInfoService({
        vscode: { workspace: { getConfiguration: () => cfg } },
        context: { workspaceState: { get: (key) => (key === "debugger" ? probe : target) } },
        cacheKeys: { debugger: "debugger", mcuCore: "mcu" },
        chipInfo: { readChipInfo: () => assert.fail("Started OpenOCD instead of XR-DAP") },
        coordinator,
        t: (key) => key,
        resolveExecutable: async () => "openocd",
        prepareConnection: async () => ({
            probe,
            target,
            transport: "swd",
            selectionIdentity: { kind: "usb", serial: "XRobot-XRDAP-bound" }
        }),
        withTarget: (options, settings, native, fallback, guards) =>
            withXrDapTarget(options, settings, probes, native, fallback, guards),
        commandContext: () => ({}),
        isDebugActive: () => false,
        onPost() {},
        onDiagnostics() {}
    });
    try {
        actualNative.available = true;
        assert.equal((await svc.read(true)).probeName, "XR-DAP");
        assert.equal((await svc.control("pause", true)).targetState, "halted");
        const count = device.writeBatches.length;
        device.word(0x1fff7a10, 0x4321);
        await assert.rejects(svc.control("continue", true), { code: "CHIP_INFO_STALE" });
        assert.equal(device.writeBatches.length, count);
        assert.deepStrictEqual(
            device.calls.map(([kind]) => kind),
            ["open", "connect", "close", "open", "connect", "close", "open", "connect", "close"]
        );
        assert.equal(coordinator.anyActive(), false);
    } finally {
        actualNative.available = available;
    }
}

(async () => {
    await scenario("Native chip info and verified Cortex-M controls bind to the selected AP", testCoreControl);
    await scenario(
        "Native fault context reads core registers and restores the original run state",
        testFaultSnapshotAndResume
    );
    await scenario(
        "Chip control uses the native connection and rejects a changed target under the chip lease",
        testChipServiceBinding
    );
    await scenario(
        "XR-DAP SPI backend exposes overlay chipInfo, fault, and temporary write adoption facets",
        async () => {
            const { createXrDapBackend } = require("../src/backends/xrdap");
            const cfg = { get: (_k, f) => f };
            const xrdap = createXrDapBackend(
                {
                    _probeConnectionService: { runOpenOcd: async () => ({ exitCode: 1, openocdTail: [] }) }
                },
                { vscode: { workspace: { getConfiguration: () => cfg } } }
            );
            assert.strictEqual(xrdap.facets.sampling.isOverlayWriteIdentity({ memoryAp: 0 }), true);
            assert.strictEqual(xrdap.facets.sampling.isOverlayWriteIdentity({ probe: "stlink.cfg" }), false);
            assert.strictEqual(xrdap.facets.chipInfo.canHandle(), false);
            assert.strictEqual(xrdap.facets.fault.canHandle(), false);
            const fallbackConn = { probe: "stlink.cfg", target: "stm32f4x.cfg" };
            assert.strictEqual(await xrdap.facets.sampling.adoptTemporaryWriteConnection(fallbackConn), fallbackConn);
            assert.deepStrictEqual(
                await xrdap.facets.chipInfo.tryWithPreparedTarget(fallbackConn, {
                    task: async () => ({ via: "xrdap" }),
                    fallback: async () => ({ via: "openocd" })
                }),
                { via: "openocd" }
            );
            assert.deepStrictEqual(
                await xrdap.facets.fault.tryWithPreparedTarget(fallbackConn, {
                    task: async () => ({ via: "xrdap" }),
                    fallback: async () => ({ via: "openocd" })
                }),
                { via: "openocd" }
            );
        }
    );
    console.log("XR-DAP core tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
