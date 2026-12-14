"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ProbeRsProcess } = require("../probeRsProcess");
const { configuredNativeHelper, isProbeRsOptions } = require("./hardwareBackend");
const { inspectElf } = require("../elfFile");
const { trustedSerial, normalizeProbeSerial, normalizeAdapterSpeed } = require("../hardware/probeConnection");
const { nativeFlashSpeed } = require("../hardware/native-flash-options");

function nativeSamplingIdentity(config) {
    return {
        backend: config.backend || "openocd",
        debugger: config.debugger || "",
        transport: config.transport || "auto",
        speed: normalizeAdapterSpeed(config.adapterSpeedKhz),
        samplingSpeed: normalizeAdapterSpeed(config.samplingAdapterSpeedKhz),
        chip: config.probeRsChip || "",
        description: config.probeRsTargetDescription || "",
        executable: config.probeRsNativePath || ""
    };
}
function nativeProbeSelection(selection) {
    if (selection?.source !== "user") return null;
    return {
        deviceId: selection.deviceId || "",
        probe: selection.probe || "",
        family: selection.family || "",
        serial: selection.probeSerial || ""
    };
}
const failure = (code, message) => Object.assign(new Error(message), { code, retryable: false });
function nativeElfMatches(session, elf) {
    const options = session?.options;
    return !isProbeRsOptions(options) || (!!elf?.sha256 && elf.sha256 === options.native?.elfSha256);
}

function assertNativeElf(session, elf) {
    if (!nativeElfMatches(session, elf))
        throw Object.assign(failure("DEBUG_ELF_SESSION_MISMATCH", "Select the ELF verified by the probe-rs session"), {
            i18nKey: "live.nativeElfMismatch"
        });
}
function catalogSerial(value, family) {
    try {
        return normalizeProbeSerial(value, family);
    } catch {
        return "";
    }
}

const NATIVE_USB_FAMILIES = Object.freeze(["cmsis-dap", "stlink", "jlink"]);

function usbSelectionIssue(selected, probe) {
    if (!selected?.deviceId || !selected.probeSerial || selected.source !== "user") return "PROBE_SELECTION_REQUIRED";
    if (!NATIVE_USB_FAMILIES.includes(selected.family) || selected.probe !== probe) return "BACKEND_UNSUPPORTED";
    return "";
}

function matchesSelectedUsbProbe(device, selected) {
    if (!selected?.probeSerial || !device || (selected.family && device.family !== selected.family)) return false;
    const serial = device.descriptorSerial || trustedSerial(device, device.family);
    if (!serial) return false;
    if (device.family !== "jlink") return serial === selected.probeSerial;
    const normalized = catalogSerial(serial, "jlink");
    return !!normalized && normalized === catalogSerial(selected.probeSerial, "jlink");
}

// Use the same identity checks for a sidebar/Agent snapshot and a fresh operation inventory.
const nativeProbeSelectionPolicy = Object.freeze({
    resolve({ probe, successfulConnection: saved }, inventory) {
        if (usbSelectionIssue(saved, probe)) return { state: "none" };
        const device = inventory.devices.find((item) => item.id === saved.deviceId);
        const selected = !device?.nativeAmbiguous && matchesSelectedUsbProbe(device, saved);
        return {
            state: selected ? "selected" : "absent",
            deviceId: selected ? saved.deviceId : "",
            source: "remembered",
            probeSerial: saved.probeSerial
        };
    },
    disabledReason(device, serial) {
        if (device.nativeAmbiguous) return "backend.nativeProbeAmbiguous";
        return serial && NATIVE_USB_FAMILIES.includes(device.family) ? "" : "backend.usbRequired";
    }
});

class NativeSamplingService {
    constructor(options) {
        this.root = options.extensionPath;
        this.snapshot = options.snapshot;
        this.selection = options.selection;
        this.inventory = options.inventory;
        this.verifications = new Map();
        this.verifiedDigests = new Map();
        this.inspect = options.inspectElf || inspectElf;
        this.getBackendGeneration = options.getBackendGeneration || (() => 0);
        this.runCatalog = options.runCatalog || require("util").promisify(require("child_process").execFile);
    }
    async listProbes(cwd, system = {}) {
        return this.listProbesWithSystem(cwd, Promise.resolve(system));
    }
    async listProbesWithSystem(cwd, systemPromise) {
        const executable = await this.resolveExecutable(this.snapshot());
        const [{ stdout }, system = {}] = await Promise.all([
            this.runCatalog(executable, ["--list-probes"], {
                cwd,
                windowsHide: true,
                timeout: 5000,
                maxBuffer: 512 * 1024,
                encoding: "utf8"
            }),
            Promise.resolve(systemPromise)
        ]);
        const catalog = JSON.parse(stdout);
        const valid = (device) =>
            device &&
            NATIVE_USB_FAMILIES.includes(device.family) &&
            /^[\da-f]{4}$/.test(device.vid) &&
            /^[\da-f]{4}$/.test(device.pid) &&
            typeof device.serial === "string" &&
            device.serial.length <= 256 &&
            device.serial.length > 0 &&
            !/[\0\r\n]/.test(device.serial) &&
            typeof device.name === "string" &&
            device.name.length <= 512;
        if (
            catalog?.protocol !== 1 ||
            (catalog.partial !== undefined && typeof catalog.partial !== "boolean") ||
            !Array.isArray(catalog.devices) ||
            catalog.devices.length > 256 ||
            !catalog.devices.every(valid)
        )
            throw failure("PROBE_RS_CATALOG_INVALID", "Invalid native probe catalog");
        const devices = new Map();
        for (const native of catalog.devices) {
            const serial = catalogSerial(native.serial, native.family);
            if (!serial) continue;
            const id = [native.vid, native.pid, serial].join(":");
            if (devices.has(id)) {
                devices.get(id).nativeAmbiguous = true;
                continue;
            }
            const metadata = system.devices?.find(
                (device) =>
                    device.family === native.family &&
                    device.vid?.toLowerCase() === native.vid &&
                    device.pid?.toLowerCase() === native.pid &&
                    catalogSerial(device.descriptorSerial || trustedSerial(device, device.family), device.family) ===
                        serial
            );
            devices.set(id, {
                ...native,
                ...metadata,
                id: metadata?.id || "probe-rs:" + id,
                descriptorSerial: native.serial,
                serial: native.serial
            });
        }
        return {
            ...system,
            available: true,
            partial: !!system.partial || catalog.partial === true,
            devices: [...devices.values()]
        };
    }
    requireSelectedProbe(config = this.snapshot()) {
        const selected = this.selection();
        const issue = usbSelectionIssue(selected, config.debugger);
        if (issue === "PROBE_SELECTION_REQUIRED")
            throw Object.assign(failure(issue, "Select a USB probe in the sidebar"), {
                i18nKey: "backend.selectUsb"
            });
        if (issue)
            throw Object.assign(failure(issue, "Select a supported USB probe in the sidebar"), {
                i18nKey: "backend.usbRequired"
            });
        return selected;
    }
    async prepareStandalone(cwd, forFlash = false, debugElf = undefined, identify = false) {
        const config = this.snapshot();
        const generation = this.getBackendGeneration();
        const selected = this.requireSelectedProbe(config);
        const inventory = await this.inventory();
        if (
            generation !== this.getBackendGeneration() ||
            JSON.stringify(selected) !== JSON.stringify(this.selection()) ||
            JSON.stringify(nativeSamplingIdentity(config)) !== JSON.stringify(nativeSamplingIdentity(this.snapshot()))
        )
            throw failure("PROBE_CONFIGURATION_CHANGED", "Probe settings changed during preparation");
        return this.prepare({
            cwd,
            inventory,
            deviceId: selected.deviceId,
            probe: selected.probe,
            profile: { kind: "usb" },
            transport: config.transport,
            adapterSpeedKhz: config.adapterSpeedKhz,
            forFlash,
            debugElf,
            identify,
            generation
        });
    }
    executablePath(config) {
        const binary = "emberprobe-probe-rs" + (process.platform === "win32" ? ".exe" : "");
        const configured = String(config.probeRsNativePath || "").trim();
        if (!configured)
            return path.join(this.root, "resources", "probe-rs", `${process.platform}-${process.arch}`, binary);
        if (!path.isAbsolute(configured) || (process.platform === "win32" && path.parse(configured).root.length === 1))
            throw Object.assign(failure("PROBE_RS_HELPER_PATH_INVALID", "The probe-rs helper needs an absolute path"), {
                i18nKey: "backend.helperAbsolutePath"
            });
        return configured;
    }
    helperIssue(config) {
        const probeRsNativePath = configuredNativeHelper(config);
        let executable;
        try {
            executable = this.executablePath({ probeRsNativePath });
        } catch (error) {
            return error.i18nKey;
        }
        if (!fs.existsSync(executable)) return "backend.helperUnavailable";
        if (!probeRsNativePath && !fs.existsSync(path.join(path.dirname(executable), "manifest.json")))
            return "backend.helperPackageInvalid";
    }
    async resolveExecutable(config) {
        const executable = this.executablePath(config);
        const bundled = !String(config.probeRsNativePath || "").trim();
        if (bundled && this.verifications.has(executable)) return this.verifications.get(executable);
        const pending = this.verifyExecutable(executable, bundled);
        if (bundled) this.verifications.set(executable, pending);
        try {
            return await pending;
        } finally {
            if (bundled) this.verifications.delete(executable);
        }
    }
    async verifyExecutable(executable, bundled) {
        const stat = await fs.promises.stat(executable).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return null;
        });
        if (!stat?.isFile())
            throw Object.assign(failure("PROBE_RS_NOT_INSTALLED", "The probe-rs helper is unavailable"), {
                i18nKey: "backend.helperUnavailable"
            });
        if (!bundled) return executable;
        const manifestPath = path.join(path.dirname(executable), "manifest.json");
        const manifestFile = await fs.promises.open(manifestPath, "r");
        let manifest;
        try {
            const buffer = Buffer.alloc(4097);
            const { bytesRead } = await manifestFile.read(buffer);
            if (bytesRead > 4096 || stat.size > 128 * 1024 * 1024)
                throw failure("PROBE_RS_PACKAGE_INVALID", "Native package exceeds its file budget");
            manifest = JSON.parse(buffer.toString("utf8", 0, bytesRead));
        } finally {
            await manifestFile.close();
        }
        const hash = crypto.createHash("sha256");
        let length = 0;
        for await (const bytes of fs.createReadStream(executable, { end: 128 * 1024 * 1024 })) {
            length += bytes.length;
            hash.update(bytes);
        }
        const digest = hash.digest("hex");
        if (
            length !== stat.size ||
            manifest.protocol !== 1 ||
            manifest.file !== path.basename(executable) ||
            manifest.sha256 !== digest
        )
            throw failure("PROBE_RS_PACKAGE_INVALID", "Bundled native sampler failed its integrity check");
        this.verifiedDigests.set(executable, digest);
        return executable;
    }
    async listChips(cwd) {
        const config = this.snapshot();
        const executable = await this.resolveExecutable(config);
        const descriptions = [];
        if (config.probeRsTargetDescription) descriptions.push(path.resolve(cwd, config.probeRsTargetDescription));
        const { stdout } = await this.runCatalog(executable, ["--list-chips", ...new Set(descriptions)], {
            cwd,
            windowsHide: true,
            timeout: 10000,
            maxBuffer: 4 * 1024 * 1024,
            encoding: "utf8"
        });
        const catalog = JSON.parse(stdout);
        const targetName = /^[A-Za-z0-9_.+-]{1,128}$/;
        if (
            catalog.protocol !== 1 ||
            !Array.isArray(catalog.chips) ||
            catalog.chips.length > 30000 ||
            catalog.chips.some(
                (chip) =>
                    !chip ||
                    typeof chip.name !== "string" ||
                    !targetName.test(chip.name) ||
                    typeof chip.family !== "string" ||
                    chip.family.length > 256 ||
                    typeof chip.core !== "string" ||
                    (chip.packageVariants !== undefined &&
                        (!Array.isArray(chip.packageVariants) ||
                            chip.packageVariants.length > 256 ||
                            chip.packageVariants.some(
                                (variant) => typeof variant !== "string" || !targetName.test(variant)
                            )))
            )
        )
            throw failure("PROBE_RS_CATALOG_INVALID", "Native sampler returned an invalid chip catalog");
        return catalog.chips;
    }
    async prepare(options) {
        const config = this.snapshot();
        const identity = nativeSamplingIdentity(config);
        const selected = this.selection();
        if (selected?.source !== "user" || !selected.probeSerial || selected.probe !== options.probe)
            throw failure("PROBE_SELECTION_REQUIRED", "Pick a USB probe in the sidebar before using native sampling");
        const device = options.inventory?.devices?.find((entry) => entry.id === options.deviceId);
        if (!device && options.inventory?.partial)
            throw Object.assign(
                failure("PROBE_RS_PROBE_INVENTORY_INCOMPLETE", "USB enumeration did not confirm the selected probe"),
                { i18nKey: "backend.nativeProbeInventoryIncomplete" }
            );
        const serial = device?.descriptorSerial || trustedSerial(device, device?.family);
        if (device?.nativeAmbiguous)
            throw Object.assign(
                failure("PROBE_RS_PROBE_AMBIGUOUS", "More than one native probe matches this identity"),
                { i18nKey: "backend.nativeProbeAmbiguous" }
            );
        if (!device || !serial || options.profile?.kind !== "usb")
            throw failure("PROBE_IDENTITY_UNVERIFIED", "Native sampling requires a verified USB probe serial");
        if (!matchesSelectedUsbProbe(device, selected))
            throw Object.assign(failure("PROBE_IDENTITY_UNVERIFIED", "The selected USB probe identity changed"), {
                i18nKey: "backend.selectUsb"
            });
        if (!/^[\da-f]{4}$/i.test(device.vid) || !/^[\da-f]{4}$/i.test(device.pid))
            throw failure("PROBE_IDENTITY_UNVERIFIED", "Cannot resolve the selected probe USB IDs");
        const chip = String(config.probeRsChip || "").trim();
        if (!chip || chip.length > 128 || !/^[A-Za-z0-9_.+-]+$/.test(chip))
            throw Object.assign(
                failure("PROBE_RS_CHIP_REQUIRED", "Select the exact probe-rs MCU model under MCU Configuration"),
                { i18nKey: "native.chipRequired" }
            );
        const executable = await this.resolveExecutable(config);
        let description = String(config.probeRsTargetDescription || "").trim();
        if (description) {
            description = path.resolve(options.cwd, description);
            const stat = fs.statSync(description);
            if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
                throw failure("PROBE_RS_TARGET_INVALID", "Native target YAML exceeds its file budget");
        }
        if (options.forFlash)
            return this.flashConnection(options, config, selected, device, serial, chip, executable, description);
        if (options.identify) {
            return {
                nativeExecutable: executable,
                nativeIdentity: identity,
                nativeSelection: nativeProbeSelection(selected),
                generation: options.generation,
                native: {
                    chip,
                    targetDescription: description || null,
                    probe: {
                        vendorId: parseInt(device.vid, 16),
                        productId: parseInt(device.pid, 16),
                        serial,
                        speedKhz: normalizeAdapterSpeed(options.adapterSpeedKhz) || 1000,
                        protocol: String(options.transport || "").replace(/^hla_/, "") === "jtag" ? "jtag" : "swd"
                    }
                }
            };
        }
        const elf = options.debugElf || config.elf;
        if (!elf) throw failure("ELF_REQUIRED", "Select the ELF currently running on the target");
        const inspected = await this.inspect(elf);
        if (
            (options.generation !== undefined && options.generation !== this.getBackendGeneration()) ||
            JSON.stringify(identity) !== JSON.stringify(nativeSamplingIdentity(this.snapshot())) ||
            config.elf !== this.snapshot().elf ||
            JSON.stringify(selected) !== JSON.stringify(this.selection())
        )
            throw failure("PROBE_CONFIGURATION_CHANGED", "Native sampling configuration changed during preparation");
        const protocol = String(options.transport || "").replace(/^hla_/, "") === "jtag" ? "jtag" : "swd";
        const manualSpeedKhz = options.debugElf
            ? 0
            : normalizeAdapterSpeed(config.samplingAdapterSpeedKhz) ||
              normalizeAdapterSpeed(options.adapterSpeedKhz) ||
              0;
        const adaptiveSpeed = !options.debugElf && manualSpeedKhz === 0 && protocol === "swd";
        return {
            backendId: "probe-rs",
            samplingBackend: "probe-rs",
            nativeExecutable: executable,
            nativeIdentity: identity,
            generation: options.generation,
            nativeSelection: nativeProbeSelection(selected),
            nativeConnectionId: crypto.randomUUID(),
            native: {
                chip,
                elf,
                elfSha256: inspected.sha256,
                targetDescription: description || null,
                vendorId: parseInt(device.vid, 16),
                productId: parseInt(device.pid, 16),
                serial,
                speedKhz: options.debugElf
                    ? nativeFlashSpeed({ adapterSpeedKhz: options.adapterSpeedKhz }, device.family)
                    : manualSpeedKhz || 1000,
                ...(adaptiveSpeed ? { adaptiveSpeed: true } : {}),
                protocol
            }
        };
    }

    async readChip(cwd) {
        const request = await this.prepareStandalone(cwd, false, undefined, true);
        if (!("native" in request) || !this.isCurrent(request))
            throw failure("PROBE_CONFIGURATION_CHANGED", "Probe settings changed");
        const helper = new ProbeRsProcess({ cwd, nativeExecutable: request.nativeExecutable });
        let observed;
        try {
            observed = await helper.start(request.native, "chip.readPassive");
        } finally {
            if (!(await helper.stop())) await helper.exitPromise;
        }
        if (!this.isCurrent(request)) throw failure("PROBE_CONFIGURATION_CHANGED", "Probe settings changed");
        return { ...observed, targetName: request.native.chip };
    }
    isCurrent(connection) {
        return (
            (connection.generation === undefined || connection.generation === this.getBackendGeneration()) &&
            JSON.stringify(connection.nativeIdentity) === JSON.stringify(nativeSamplingIdentity(this.snapshot())) &&
            JSON.stringify(connection.nativeSelection) === JSON.stringify(nativeProbeSelection(this.selection()))
        );
    }

    flashConnection(options, config, selected, device, serial, chip, executable, description = "") {
        const identity = nativeSamplingIdentity(config);
        const executableSha256 = this.verifiedDigests.get(executable);
        return {
            nativeExecutable: executable,
            ...(executableSha256 ? { executableSha256 } : {}),
            ...(description ? { targetDescription: description } : {}),
            probe: selected.probe,
            probeSerial: serial,
            deviceId: options.deviceId,
            transport: "swd",
            adapterSpeedKhz: nativeFlashSpeed(config, device.family),
            chip,
            selectionIdentity: {
                kind: "usb",
                family: device.family,
                deviceId: options.deviceId,
                vendorId: parseInt(device.vid, 16),
                productId: parseInt(device.pid, 16),
                serial
            },
            assertCurrent: () => {
                if (
                    (options.generation !== undefined && options.generation !== this.getBackendGeneration()) ||
                    JSON.stringify(identity) !== JSON.stringify(nativeSamplingIdentity(this.snapshot())) ||
                    JSON.stringify(selected) !== JSON.stringify(this.selection())
                )
                    throw failure("PROBE_CONFIGURATION_CHANGED", "Probe settings changed during Flash preparation");
            }
        };
    }
}
module.exports = {
    NativeSamplingService,
    NATIVE_USB_FAMILIES,
    nativeProbeSelectionPolicy,
    nativeSamplingIdentity,
    nativeProbeSelection,
    nativeElfMatches,
    assertNativeElf
};
