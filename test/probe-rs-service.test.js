"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { scenario } = require("./helpers/scenario");
const { NativeSamplingService, nativeSamplingIdentity } = require("../src/services/nativeSamplingService");

async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-native-config-"));
    const helper = path.join(root, "helper");
    const description = path.join(root, "chip.yaml");
    fs.writeFileSync(helper, "fake native executable");
    fs.writeFileSync(description, "name: test");
    let config = {
        elf: "firmware.elf",
        backend: "probe-rs",
        probeRsChip: "STM32F407ZG",
        probeRsNativePath: helper,
        probeRsTargetDescription: description,
        samplingAdapterSpeedKhz: 4000
    };
    let selection = { source: "user", probe: "cmsis-dap.cfg", probeSerial: "test-probe" };
    const options = {
        cwd: root,
        probe: "cmsis-dap.cfg",
        deviceId: "device",
        transport: "swd",
        profile: { kind: "usb" },
        inventory: { devices: [{ id: "device", serial: "test-probe", vid: "1a86", pid: "8012", family: "cmsis-dap" }] }
    };
    const service = new NativeSamplingService({
        extensionPath: root,
        snapshot: () => config,
        selection: () => selection,
        inspectElf: async () => ({ sha256: "digest" })
    });
    try {
        await scenario("native settings retain exact selected USB identity", async () => {
            const result = await service.prepare(options);
            assert.equal(result.samplingBackend, "probe-rs");
            assert.equal(result.native.serial, "test-probe");
            assert.equal(result.native.vendorId, 0x1a86);
            assert.equal(result.native.speedKhz, 4000);
            assert.equal(result.native.elfSha256, "digest");
            assert.deepEqual(result.nativeIdentity, nativeSamplingIdentity(config));
            const manualPrepared = await service.prepare(options);
            assert.equal(manualPrepared.native.speedKhz, 4000);
            assert.equal(manualPrepared.native.adaptiveSpeed, undefined);
            const original = config;
            config = { ...config, samplingAdapterSpeedKhz: 0 };
            assert.equal(
                (await service.prepare({ ...options, adapterSpeedKhz: 2000, transport: "jtag" })).native.protocol,
                "jtag"
            );
            const autoPrepared = await service.prepare(options);
            assert.equal(autoPrepared.native.speedKhz, 1000);
            assert.equal(autoPrepared.native.adaptiveSpeed, true);
            const jtagPrepared = await service.prepare({ ...options, transport: "hla_jtag" });
            assert.equal(jtagPrepared.native.protocol, "jtag");
            assert.equal(jtagPrepared.native.adaptiveSpeed, undefined);
            // Flash and debug launch use faster probe-aware defaults when adapterSpeedKhz is automatic (0).
            const flashDap = await service.prepare({ ...options, forFlash: true });
            assert.equal(flashDap.adapterSpeedKhz, 4000);
            assert.equal((await service.prepare({ ...options, debugElf: "firmware.elf" })).native.speedKhz, 4000);
            config = { ...config, adapterSpeedKhz: 2000 };
            assert.equal((await service.prepare({ ...options, forFlash: true })).adapterSpeedKhz, 2000);
            config = { ...config, adapterSpeedKhz: 0 };
            const originalSelection = selection;
            selection = { source: "user", probe: "interface/stlink.cfg", probeSerial: "st-serial" };
            const stOptions = {
                ...options,
                probe: "interface/stlink.cfg",
                inventory: {
                    devices: [{ id: "device", serial: "st-serial", vid: "0483", pid: "3748", family: "stlink" }]
                }
            };
            assert.equal((await service.prepare({ ...stOptions, forFlash: true })).adapterSpeedKhz, 8000);
            assert.equal((await service.prepare({ ...stOptions, debugElf: "firmware.elf" })).native.speedKhz, 8000);
            selection = originalSelection;
            config = original;
        });
        await scenario("standalone admission uses the fresh USB inventory and the selected device", async () => {
            const originalSelection = selection;
            const originalConfig = config;
            config = { ...config, debugger: "cmsis-dap.cfg", transport: "swd" };
            selection = { ...selection, family: "cmsis-dap", deviceId: "device" };
            service.inventory = async () => options.inventory;
            assert.equal((await service.prepareStandalone(root)).native.serial, "test-probe");
            service.inventory = async () => {
                selection = originalSelection;
                return options.inventory;
            };
            await assert.rejects(service.prepareStandalone(root), { code: "PROBE_CONFIGURATION_CHANGED" });
            config = originalConfig;
        });
        await scenario("Native inventory retains real USB identity and marks duplicates", async () => {
            const original = service.runCatalog;
            const probe = { family: "jlink", vid: "1366", pid: "0101", serial: "000020781318", name: "J-Link" };
            const metadata = { ...probe, descriptorSerial: "20781318", id: "os-jlink", serial: "20781318" };
            service.runCatalog = async (_exe, args) => {
                assert.deepStrictEqual(args, ["--list-probes"]);
                return { stdout: JSON.stringify({ protocol: 1, devices: [probe, { ...probe, serial: "20781318" }] }) };
            };
            try {
                const { devices } = await service.listProbes(root, { devices: [metadata] });
                assert.equal(devices.length, 1);
                assert.equal(devices[0].id, "os-jlink");
                assert.equal(devices[0].descriptorSerial, probe.serial);
                assert.equal(devices[0].nativeAmbiguous, true);
            } finally {
                service.runCatalog = original;
            }
        });
        await scenario(
            "Partial descriptor enumeration retains known probes without pretending a missing probe was ruled out",
            async () => {
                const original = service.runCatalog;
                const [device] = options.inventory.devices;
                const native = {
                    family: device.family,
                    vid: device.vid,
                    pid: device.pid,
                    serial: device.serial,
                    name: "DAP"
                };
                const partial = { protocol: 1, partial: true, devices: [native] };
                let catalog = partial;
                service.runCatalog = async () => ({ stdout: JSON.stringify(catalog) });
                try {
                    const inventory = await service.listProbes(root, options.inventory);
                    assert.equal(inventory.available, true);
                    assert.equal(inventory.partial, true);
                    assert.equal(inventory.devices[0].id, device.id);
                    assert.equal((await service.prepare({ ...options, inventory })).native.serial, device.serial);
                    await assert.rejects(service.prepare({ ...options, inventory, deviceId: "missing" }), {
                        code: "PROBE_RS_PROBE_INVENTORY_INCOMPLETE"
                    });
                    catalog = { ...partial, partial: "true" };
                    await assert.rejects(service.listProbes(root), { code: "PROBE_RS_CATALOG_INVALID" });
                } finally {
                    service.runCatalog = original;
                }
            }
        );
        await scenario("A helper path must be absolute even when set in User settings", async () => {
            const original = config;
            const relative = path.basename(helper);
            config = { ...original, probeRsNativePath: relative };
            try {
                const settings = { inspect: () => ({ globalValue: relative }) };
                assert.equal(service.helperIssue(settings), "backend.helperAbsolutePath");
                await assert.rejects(service.listProbes(root), { code: "PROBE_RS_HELPER_PATH_INVALID" });
            } finally {
                config = original;
            }
        });
        await scenario("missing identity, tools and target are rejected without hardware", async () => {
            const originalSelection = selection;
            selection = { ...selection, source: "auto" };
            await assert.rejects(service.prepare(options), { code: "PROBE_SELECTION_REQUIRED" });
            selection = originalSelection;
            await assert.rejects(service.prepare({ ...options, deviceId: "missing" }), {
                code: "PROBE_IDENTITY_UNVERIFIED"
            });
            await assert.rejects(service.prepare({ ...options, profile: { kind: "tcp" } }), {
                code: "PROBE_IDENTITY_UNVERIFIED"
            });
            const original = config;
            config = { ...original, probeRsChip: "" };
            await assert.rejects(service.prepare(options), {
                code: "PROBE_RS_CHIP_REQUIRED",
                i18nKey: "native.chipRequired"
            });
            config = { ...original, probeRsNativePath: path.join(root, "missing") };
            await assert.rejects(service.prepare(options), { code: "PROBE_RS_NOT_INSTALLED" });
            config = { ...original, probeRsTargetDescription: root };
            await assert.rejects(service.prepare(options), { code: "PROBE_RS_TARGET_INVALID" });
            config = { ...original, elf: "" };
            await assert.rejects(service.prepare(options), { code: "ELF_REQUIRED" });
            config = original;
        });
        await scenario("configuration changed during ELF inspection is cancelled", async () => {
            const changing = new NativeSamplingService({
                extensionPath: root,
                snapshot: () => config,
                selection: () => selection,
                inspectElf: async () => {
                    config = { ...config, probeRsChip: "different" };
                    return { sha256: "digest" };
                }
            });
            await assert.rejects(changing.prepare(options), { code: "PROBE_CONFIGURATION_CHANGED" });
        });
        await scenario("chip catalog is bounded, validated and does not require a selected probe", async () => {
            const target = {
                name: "STM32F407VG",
                family: "STM32F4 Series",
                core: "armv7em",
                packageVariants: ["STM32F407VGTx"]
            };
            let stdout = JSON.stringify({
                protocol: 1,
                chips: [target]
            });
            const catalog = new NativeSamplingService({
                extensionPath: root,
                snapshot: () => config,
                selection: () => null,
                runCatalog: async (executable, args, options) => {
                    assert.equal(executable, helper);
                    assert.deepEqual(args, ["--list-chips", description]);
                    assert.equal(options.windowsHide, true);
                    assert.equal(options.timeout, 10000);
                    assert.equal(options.maxBuffer, 4 * 1024 * 1024);
                    return { stdout };
                }
            });
            assert.deepStrictEqual(await catalog.listChips(root), [target]);
            stdout = '{"protocol":2,"chips":[]}';
            await assert.rejects(catalog.listChips(root), { code: "PROBE_RS_CATALOG_INVALID" });
            stdout = '{"protocol":1,"chips":[{"name":"bad/path"}]}';
            await assert.rejects(catalog.listChips(root), { code: "PROBE_RS_CATALOG_INVALID" });
            stdout = JSON.stringify({ protocol: 1, chips: [{ ...target, packageVariants: ["bad/path"] }] });
            await assert.rejects(catalog.listChips(root), { code: "PROBE_RS_CATALOG_INVALID" });
        });
        await scenario("bundled native executables are hash checked and C593 uses its built-in target", async () => {
            const directory = path.join(root, "resources", "probe-rs", `${process.platform}-${process.arch}`);
            fs.mkdirSync(directory, { recursive: true });
            const name = "emberprobe-probe-rs" + (process.platform === "win32" ? ".exe" : "");
            fs.writeFileSync(path.join(directory, name), "binary");
            fs.writeFileSync(
                path.join(directory, "manifest.json"),
                JSON.stringify({
                    protocol: 1,
                    file: name,
                    sha256: crypto.createHash("sha256").update("binary").digest("hex")
                })
            );
            config = { ...config, probeRsNativePath: "", probeRsTargetDescription: "", probeRsChip: "STM32C593RGT6" };
            let checks = 0;
            const verifyExecutable = service.verifyExecutable.bind(service);
            service.verifyExecutable = (...args) => {
                checks++;
                return verifyExecutable(...args);
            };
            await Promise.all([service.resolveExecutable(config, root), service.resolveExecutable(config, root)]);
            assert.equal(checks, 1);
            const result = await service.prepare(options);
            assert.equal(checks, 2);
            assert.equal(result.native.targetDescription, null);
            fs.writeFileSync(path.join(directory, name), "tampered");
            await assert.rejects(service.prepare(options), { code: "PROBE_RS_PACKAGE_INVALID" });
        });
        await scenario(
            "prepare with forFlash passes custom target descriptions and accepts any probe-rs chip",
            async () => {
                config = {
                    ...config,
                    probeRsNativePath: helper,
                    probeRsChip: "CustomChipX1",
                    probeRsTargetDescription: description,
                    transport: "swd"
                };
                const prepared = await service.prepare({ ...options, forFlash: true });
                assert.equal(prepared.chip, "CustomChipX1");
                assert.equal(prepared.targetDescription, description);
            }
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}
main()
    .then(() => console.log("probe-rs configuration tests passed"))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
