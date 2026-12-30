"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const { resolveProbeConnection } = require("../src/hardware/probeConnection");
const { resolveInterfaceTransport, prepareProbeConnection } = require("../src/hardware/probePreflight");
const { detectProbe } = require("../src/hardware/probeDetection");
const { ManagedOpenOcdSession } = require("../src/liveWatch");

async function main() {
    const inventory = { available: true, notes: [], devices: [{ family: "jlink", serial: "1234", id: "usb-1" }] };
    const config = { probe: "jlink.cfg", target: "stm32f4x.cfg", transport: "auto" };
    assert.strictEqual(
        resolveProbeConnection(config, { ...inventory, devices: [{ family: "jlink", serial: "1234" }] }).transport,
        "swd"
    );
    for (const target of ["stm32f4x.cfg", "stm32l0.cfg", "geehy/apm32f1x.cfg", "nordic/nrf52.cfg", "rp2040.cfg"])
        assert.strictEqual(resolveProbeConnection({ ...config, target }, inventory).transport, "swd");
    await scenario("New Arm targets use SWD on J-Link and preserve explicit transport", () => {
        for (const target of [
            "lpc4350_spifi.cfg",
            "fm4_mb9bf568r.cfg",
            "artery/at32f4x.cfg",
            "gigadevice/gd32f1x0.cfg",
            "gigadevice/gd32f3x0-128.cfg"
        ]) {
            assert.strictEqual(resolveProbeConnection({ ...config, target }, inventory).transport, "swd");
            assert.strictEqual(
                resolveProbeConnection({ ...config, target, transport: "jtag" }, inventory).transport,
                "jtag"
            );
        }
    });
    for (const target of [
        "hpmicro/hpm6750evk2.cfg",
        "sifive/hifive1-rev-b.cfg",
        "gd32vf103.cfg",
        "gigadevice/gd32vf103.cfg",
        "esp32.cfg",
        "custom.cfg",
        "gigadevice/custom.cfg"
    ])
        assert.strictEqual(resolveProbeConnection({ ...config, target }, inventory).transport, "auto");

    // Legacy record with extra fields (deviceId, fingerprint, transport: "jtag")
    const legacyConnection = {
        version: 1,
        probe: "jlink.cfg",
        probeSerial: "1234",
        deviceId: "usb-1",
        target: "stm32f4x.cfg",
        transport: "jtag",
        fingerprint: "legacy-v1"
    };
    // Reading legacy record must only use probe and probeSerial; legacy transport must NOT be reused
    const resolvedLegacy = resolveProbeConnection({ ...config, successfulConnection: legacyConnection }, inventory);
    assert.strictEqual(resolvedLegacy.probeSerial, "1234");
    assert.strictEqual(resolvedLegacy.selection.probe, "remembered");
    assert.strictEqual(
        resolvedLegacy.transport,
        "swd",
        "known Cortex-M uses SWD; old recorded transport is not reused"
    );
    assert.strictEqual(resolvedLegacy.selection.transport, "cortex-m");

    // User explicit transport takes highest priority over remembered and target defaults
    const explicitUser = resolveProbeConnection(
        { ...config, transport: "jtag", successfulConnection: legacyConnection },
        inventory
    );
    assert.strictEqual(explicitUser.transport, "jtag");
    assert.strictEqual(explicitUser.selection.transport, "explicit");

    // SWD-only C0 and the C5/H5/H7RS/N6/U0/U3/WBA/GD32E23 scripts must not inherit J-Link's JTAG default
    for (const target of [
        "stm32c0x.cfg",
        "stm32c5x.cfg",
        "stm32h5x.cfg",
        "stm32h7rsx.cfg",
        "stm32n6x.cfg",
        "stm32u0x.cfg",
        "stm32u3x.cfg",
        "stm32wba2x.cfg",
        "stm32wba5x.cfg",
        "stm32wba6x.cfg",
        "stm32wbax.cfg",
        "gigadevice/gd32e23x.cfg"
    ]) {
        const resolved = resolveProbeConnection(
            { ...config, target, successfulConnection: legacyConnection },
            inventory
        );
        assert.strictEqual(resolved.transport, "swd", target);
        assert.strictEqual(resolved.selection.transport, "cortex-m", target);
    }

    // Non-Cortex-M target uses script default
    const nonCortex = resolveProbeConnection(
        { ...config, target: "gd32vf103.cfg", successfulConnection: legacyConnection },
        inventory
    );
    assert.strictEqual(nonCortex.transport, "auto");
    assert.strictEqual(nonCortex.selection.transport, "script-default");

    // Streamlined record with only probe and probeSerial
    const streamlinedConnection = {
        version: 1,
        probe: "jlink.cfg",
        probeSerial: "1234"
    };
    const resolvedStreamlined = resolveProbeConnection(
        { ...config, successfulConnection: streamlinedConnection },
        inventory
    );
    assert.strictEqual(resolvedStreamlined.probeSerial, "1234");
    assert.strictEqual(resolvedStreamlined.selection.probe, "remembered");
    assert.strictEqual(resolvedStreamlined.transport, "swd");

    // Device missing or ambiguous handling: never switches to other probes
    const cached = { ...config, successfulConnection: legacyConnection };
    // Without inventory the remembered serial is passed so OpenOCD cannot open another probe.
    const offline = resolveProbeConnection(cached, { available: false, devices: [] });
    assert.strictEqual(offline.adapterSerial, offline.probeSerial);
    assert.strictEqual(offline.selection.inventory, "unconfirmed");
    assert.throws(() => resolveProbeConnection(cached, { ...inventory, devices: [] }), {
        code: "PROBE_SELECTED_NOT_FOUND"
    });
    assert.throws(
        () =>
            resolveProbeConnection(cached, {
                ...inventory,
                devices: [...inventory.devices, ...inventory.devices]
            }),
        { code: "PROBE_IDENTITY_AMBIGUOUS" }
    );
    // The remembered exact serial is enforced by OpenOCD even beside a serial-less probe.
    const besideAnonymous = resolveProbeConnection(cached, {
        ...inventory,
        devices: [...inventory.devices, { family: "jlink", serial: "" }]
    });
    assert.strictEqual(besideAnonymous.adapterSerial, besideAnonymous.probeSerial);

    const launch = {
        executable: "fake",
        scriptsRoot: "scripts",
        probePath: "interface/jlink.cfg",
        targetPath: "target/stm32f4x.cfg"
    };
    let calls = 0;
    const query = async (_exe, args) => {
        calls++;
        assert(args.includes("noinit"));
        assert(!args.includes("init") && !args.includes(launch.targetPath));
        return "EP_TRANSPORT=swd\n";
    };
    assert.strictEqual(await resolveInterfaceTransport(launch, "swd", query), "swd");
    assert.strictEqual(await resolveInterfaceTransport(launch, "auto", async () => "EP_TRANSPORT=jtag\n"), "jtag");
    await assert.rejects(resolveInterfaceTransport(launch, "hla_swd", query), { code: "OPENOCD_TRANSPORT_INVALID" });
    await assert.rejects(
        resolveInterfaceTransport(launch, "swd", async () => {
            throw new Error("JTAG-only script");
        }),
        { code: "OPENOCD_TRANSPORT_INVALID" }
    );
    await assert.rejects(
        resolveInterfaceTransport(launch, "swd", async () => "EP_TRANSPORT=jtag"),
        { code: "PROBE_CAPABILITY_UNKNOWN" }
    );
    await assert.rejects(
        resolveInterfaceTransport(launch, "auto", async () => "unknown output"),
        { code: "PROBE_CAPABILITY_UNKNOWN" }
    );
    const dependencies = {
        resolveLaunch: () => launch,
        checkCapability: async () => ({ adapterFamily: "jlink" }),
        listProbes: async () => inventory,
        resolveTransport: (l, t) => resolveInterfaceTransport(l, t, query)
    };
    const prepared = await prepareProbeConnection(config, dependencies);
    assert.strictEqual(prepared.transport, "swd");
    assert.strictEqual(calls, 2, "one validation per preparation; no fallback attempts");
    assert.strictEqual(prepared.fingerprint, undefined, "fingerprint is removed from preflight output");

    const discovered = await detectProbe({ usbInventory: async () => "", listProbes: async () => inventory });
    assert.strictEqual(discovered.probe, "jlink.cfg");
    assert.strictEqual(
        (await detectProbe({ usbInventory: async () => "ST-Link", listProbes: async () => inventory })).probe,
        ""
    );

    let confirmations = 0;
    const session = new ManagedOpenOcdSession({}, { onConnectionConfirmed: () => confirmations++ });
    session.stopped = false;
    session._readMemoryBytes = async () => null;
    const items = [{ name: "x", address: 0x20000000, size: 4 }];
    await session._readItems(items, 0);
    assert.strictEqual(confirmations, 0);
    session._readMemoryBytes = async () => [1, 2, 3, 4];
    await session._readItems(items, 0);
    await session._readItems(items, 1);
    assert.strictEqual(confirmations, 1);
    const cancelled = new ManagedOpenOcdSession({}, { onConnectionConfirmed: () => confirmations++ });
    cancelled._readMemoryBytes = async () => {
        cancelled.sampleEpoch++;
        return [1, 2, 3, 4];
    };
    await assert.rejects(cancelled._readItems(items, 0, { epoch: cancelled.sampleEpoch }), {
        code: "LIVE_READ_CANCELLED"
    });
    assert.strictEqual(confirmations, 1);

    await scenario("Reuse sysfs discovery and preserve ambiguity across adapter families", async () => {
        const path = require("path");
        const { listProbes } = require("../src/hardware/probeInventory");
        function sysfs(devices, entries = Object.keys(devices)) {
            const reads = [];
            return {
                platform: "linux",
                family: "all",
                readdir: async () => entries,
                readFile: async (filename) => {
                    const id = path.basename(path.dirname(filename));
                    const key = path.basename(filename);
                    reads.push(`${id}/${key}`);
                    const value = devices[id]?.[key];
                    if (value instanceof Error) throw value;
                    if (value === undefined) throw Object.assign(new Error("No attribute"), { code: "ENOENT" });
                    return value;
                },
                reads
            };
        }
        const fixture = sysfs(
            {
                "1-2": { idVendor: "1FC9\n", idProduct: "ABCD\n", product: "Development board\n", serial: "000Aa1\n" },
                "1-2:1.0": { interface: "CMSIS-DAP v2\n" },
                "1-2:1.1": { interface: "Virtual serial port\n" },
                "1-3": { idVendor: "1366", idProduct: "0101", product: "J-Link", serial: "000123\n" },
                "1-4": { idVendor: "0483", idProduct: "374b", product: "USB Composite Device", serial: "000Bc2\n" },
                "1-5": { idVendor: "0451", idProduct: "bef3", product: "XDS110\n" },
                "1-6": { idVendor: "0416", idProduct: "511b", product: "Nu-Link\n" }
            },
            ["1-2", "1-2:1.0", "1-2:1.1", "1-3", "1-4", "1-5", "1-6", "usb1", "../../outside", "1-2.bad", "1-7:1.0"]
        );
        const inventory = await listProbes(fixture);
        const detected = await detectProbe({
            platform: "linux",
            usbInventory: () => assert.fail("Reuse sysfs names without a second enumeration"),
            listProbes: async () => inventory
        });
        assert.strictEqual(detected.probe, "");
        assert.strictEqual(detected.candidates.length, 5, "Mixed supported adapter families must remain ambiguous");
    });

    await scenario("Use platform inventory fallbacks only when primary enumeration fails", async () => {
        const { usbInventory } = require("../src/hardware/probeDetection");
        const fallback = await usbInventory({
            platform: "linux",
            readdir: async () => {
                throw new Error("No sysfs");
            },
            run: async (command) => {
                assert.strictEqual(command, "lsusb");
                return { stdout: "CMSIS-DAP" };
            }
        });
        assert.strictEqual(fallback, "CMSIS-DAP");
        const winNames = await usbInventory({
            platform: "win32",
            nativeList: () => [{ name: "ST-LINK" }, { name: "XDS110" }],
            run: () => assert.fail("No PowerShell after native enumeration")
        });
        assert(winNames.includes("ST-LINK") && winNames.includes("XDS110"));
        const winFallback = await usbInventory({
            platform: "win32",
            nativeList: () => {
                throw new Error("No native runtime");
            },
            run: async () => ({ stdout: "J-Link" })
        });
        assert.strictEqual(winFallback, "J-Link");
    });

    console.log("Automatic transport, streamlined history, discovery and read confirmation tests passed");
}
main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
