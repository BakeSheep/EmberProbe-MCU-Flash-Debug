"use strict";
const { USB_PROFILES, matchesUsbIds } = require("./probeProfile");
const { boardArch } = require("./boardFlash");
const { targetArch } = require("./targetDetection");

function connectionError(code, message, details = {}) {
    const key = {
        PROBE_SELECTION_REQUIRED: "probe.selectionRequired",
        PROBE_SELECTION_UNSUPPORTED: "probe.selectionUnsupported",
        PROBE_IDENTITY_AMBIGUOUS: "probe.identityAmbiguous",
        PROBE_IDENTITY_UNVERIFIED: "probe.identityUnverified",
        PROBE_CAPABILITY_UNKNOWN: "probe.capabilityUnknown",
        PROBE_DRIVER_MISSING: "probe.driverMissing",
        PROBE_HLA_UNSUPPORTED: "probe.hlaUnsupported",
        PROBE_CONFIGURATION_CHANGED: "probe.configurationChanged",
        PROBE_SESSION_STALE: "probe.staleConnection",
        PROBE_SERIAL_INVALID: "probe.serialInvalid"
    }[code];
    return Object.assign(new Error(message), {
        code,
        category: "configuration",
        retryable: false,
        details,
        ...(key ? { i18nKey: key, i18nParams: details } : {})
    });
}

function normalizeProbeSerial(value = "", family = "") {
    const text = String(value).trim();
    if (!text) return "";
    if (family !== "jlink") {
        if (!/^[A-Za-z0-9_.: -]{1,128}$/.test(text))
            throw connectionError(
                "PROBE_SERIAL_INVALID",
                "Probe serial must contain 1..128 ASCII letters, digits, spaces or _.:-"
            );
        return text;
    }
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1 || Number(text) > 0xffffffff)
        throw connectionError("PROBE_SERIAL_INVALID", "J-Link serial must be a decimal integer from 1 to 4294967295");
    return String(Number(text));
}

/** @param {number|string} value */
function normalizeAdapterSpeed(value = 0) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0 || number > 0x7fffffff)
        throw connectionError(
            "ADAPTER_SPEED_INVALID",
            "Adapter speed must be an integer kHz value; 0 uses the script default"
        );
    return number;
}

function normalizeCmsisDapQuirk(value = "auto") {
    if (value === undefined || value === null || value === "") return "auto";
    if (["auto", "enable", "disable"].includes(value)) return value;
    throw connectionError("CMSIS_DAP_QUIRK_INVALID", 'CMSIS-DAP quirk mode must be "auto", "enable", or "disable"');
}

/** @param {unknown} [value] */
function normalizeDapPowerDownOnExit(value = false) {
    if (value === undefined || value === null || value === "") return false;
    if (typeof value === "boolean") return value;
    throw connectionError("DAP_POWER_DOWN_INVALID", "dapPowerDownOnExit must be a boolean");
}

const STM32_QUADSPI_TARGETS = Object.freeze([
    "stm32f4x.cfg",
    "stm32f7x.cfg",
    "stm32g4x.cfg",
    "stm32h7x.cfg",
    "stm32h7x_dual_bank.cfg",
    "stm32l4x.cfg"
]);
const STM32_OCTOSPI_TARGETS = Object.freeze(["stm32h7x.cfg", "stm32h7x_dual_bank.cfg", "stm32l4x.cfg"]);
const STM32_DUAL_BANK_TARGETS = Object.freeze(["stm32h7x.cfg", "stm32h7x_dual_bank.cfg"]);
const MAX32_QSPI_TARGETS = Object.freeze(["max32690.cfg"]);

const OPENOCD_FLASH_PRESETS = Object.freeze({
    "": Object.freeze({ targets: Object.freeze([]), vars: Object.freeze([]) }),
    quadspi: Object.freeze({
        targets: STM32_QUADSPI_TARGETS,
        vars: Object.freeze([Object.freeze(["QUADSPI", "1"])])
    }),
    octospi1: Object.freeze({
        targets: STM32_OCTOSPI_TARGETS,
        vars: Object.freeze([Object.freeze(["OCTOSPI1", "1"])])
    }),
    octospi2: Object.freeze({
        targets: STM32_OCTOSPI_TARGETS,
        vars: Object.freeze([Object.freeze(["OCTOSPI2", "1"])])
    }),
    "octospi1+octospi2": Object.freeze({
        targets: STM32_OCTOSPI_TARGETS,
        vars: Object.freeze([Object.freeze(["OCTOSPI1", "1"]), Object.freeze(["OCTOSPI2", "1"])])
    }),
    dual_bank: Object.freeze({
        targets: STM32_DUAL_BANK_TARGETS,
        vars: Object.freeze([Object.freeze(["DUAL_BANK", "1"])])
    }),
    "dual_bank+quadspi": Object.freeze({
        targets: STM32_DUAL_BANK_TARGETS,
        vars: Object.freeze([Object.freeze(["DUAL_BANK", "1"]), Object.freeze(["QUADSPI", "1"])])
    }),
    "dual_bank+octospi1": Object.freeze({
        targets: STM32_DUAL_BANK_TARGETS,
        vars: Object.freeze([Object.freeze(["DUAL_BANK", "1"]), Object.freeze(["OCTOSPI1", "1"])])
    }),
    "dual_bank+octospi2": Object.freeze({
        targets: STM32_DUAL_BANK_TARGETS,
        vars: Object.freeze([Object.freeze(["DUAL_BANK", "1"]), Object.freeze(["OCTOSPI2", "1"])])
    }),
    "dual_bank+octospi1+octospi2": Object.freeze({
        targets: STM32_DUAL_BANK_TARGETS,
        vars: Object.freeze([
            Object.freeze(["DUAL_BANK", "1"]),
            Object.freeze(["OCTOSPI1", "1"]),
            Object.freeze(["OCTOSPI2", "1"])
        ])
    }),
    max32_qspi: Object.freeze({
        targets: MAX32_QSPI_TARGETS,
        vars: Object.freeze([Object.freeze(["MAX32_QSPI_ENABLE", "1"])])
    })
});

/** @param {unknown} [value] */
function normalizeOpenOcdFlashPreset(value = "") {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string")
        throw connectionError("OPENOCD_FLASH_PRESET_INVALID", "openocdFlashPreset must be a string");
    const preset = value.trim();
    if (!Object.hasOwn(OPENOCD_FLASH_PRESETS, preset))
        throw connectionError(
            "OPENOCD_FLASH_PRESET_INVALID",
            `Unsupported OpenOCD Flash preset: "${preset}". Expected one of: ${Object.keys(OPENOCD_FLASH_PRESETS).filter(Boolean).join(", ")}`
        );
    return preset;
}

/** @param {unknown} preset @param {string} target */
function openOcdFlashPresetArgs(preset, target) {
    const normalized = normalizeOpenOcdFlashPreset(preset);
    if (!normalized) return [];
    const entry = OPENOCD_FLASH_PRESETS[normalized];
    const targetName = String(target || "")
        .replace(/\\/g, "/")
        .toLowerCase();
    if (!entry.targets.includes(targetName)) {
        throw connectionError(
            "OPENOCD_FLASH_PRESET_INVALID",
            `OpenOCD Flash preset "${normalized}" does not apply to target "${target || "(unset)"}". Supported targets: ${entry.targets.join(", ")}`,
            { preset: normalized, target: String(target || ""), supportedTargets: [...entry.targets] }
        );
    }
    return entry.vars.flatMap(([name, val]) => ["-c", `set ${name} ${val}`]);
}

function isJlink(config) {
    return config.adapterFamily === "jlink" || /(?:^|\/)jlink\.cfg$/i.test(config.probe || config.debugger || "");
}

function probeFamily(config) {
    const probe = config.probe || config.debugger || "";
    if (config.profile) return config.profile.family;
    if (config.adapterFamily === "jlink") return "jlink";
    if (["cmsis-dap", "cmsis_dap"].includes(config.adapterFamily)) return "cmsis-dap";
    if (config.adapterFamily === "st-link" || (config.adapterFamily === "hla" && /(?:^|\/)stlink/i.test(probe)))
        return "stlink";
    if (config.adapterFamily) return USB_PROFILES[config.adapterFamily]?.family || "";
    if (isJlink(config)) return "jlink";
    if (/(?:^|\/)cmsis-dap\.cfg$/i.test(probe)) return "cmsis-dap";
    if (/(?:^|\/)stlink(?:-v[123])?\.cfg$/i.test(probe)) return "stlink";
    const driver = probe.replace(/^.*\//, "").replace(/\.cfg$/i, "");
    if (["xds110", "nulink", "ft232r", "kitprog", "vsllink", "ti-icdi", "ch347", "cklink"].includes(driver))
        return driver;
    return "";
}

// Settings and resolved hardware identities have separate purposes. Never compare device metadata to settings.
function resolvedConnectionIdentity(connection = {}) {
    return {
        ...connectionIdentity(connection),
        ...(connection.selectionIdentity ? { selectionIdentity: connection.selectionIdentity } : {})
    };
}

function assertWriteIdentity(connection = {}) {
    const identity = connection?.selectionIdentity || connection;
    if ((identity?.kind === "usb" || identity?.transportKind === "usb") && identity.anonymous && !identity.attachmentId)
        throw connectionError(
            "PROBE_IDENTITY_UNVERIFIED",
            "Cannot verify this probe attachment before writing; configure an exact serial number",
            {}
        );
}

function canRememberWrite(connection = {}) {
    return !connection?.anonymous && !connection?.selectionIdentity?.anonymous;
}

function hasVerifiedTargetIdentity(targetIdentity) {
    const { normalizeTargetIdentity, allZeroIdentityFields } = require("../chip/targetIdentity");
    const identity = normalizeTargetIdentity(targetIdentity);
    return Boolean(
        identity &&
        !allZeroIdentityFields(identity).length &&
        Object.keys(identity).every((key) => targetIdentity[key] == null || typeof targetIdentity[key] === "string")
    );
}

// Single-connection verification for fullAccess: allows non-anonymous probes as well as a uniquely verified
// serial-less USB attachment (complete USB inventory attachmentId) or a connection with a verified non-zero
// target chip identity. Never allows writing 24-hour persistent grants (see canRememberWrite).
/** @param {any} [connection] */
function canExecuteOnVerifiedConnection(connection = {}) {
    if (!connection || typeof connection !== "object") return false;
    if (canRememberWrite(connection)) return true;
    const identity = connection.selectionIdentity || connection;
    const isUsb = identity?.kind === "usb" || identity?.transportKind === "usb" || connection.transportKind === "usb";
    if (isUsb && Boolean(identity?.attachmentId || connection.attachmentId)) return true;
    return hasVerifiedTargetIdentity(connection.targetIdentity || identity?.targetIdentity);
}

function connectionIdentity(config = {}) {
    const openocdFlashPreset = normalizeOpenOcdFlashPreset(config.openocdFlashPreset);
    return {
        probe: String(config.probe || config.debugger || ""),
        target: String(config.target || config.mcu || ""),
        transport: config.transport || "auto",
        probeSerial: normalizeProbeSerial(config.probeSerial, probeFamily(config)),
        adapterSpeedKhz: normalizeAdapterSpeed(config.adapterSpeedKhz),
        openocd: String(config.openocd || config.executable || config.openocdPath || ""),
        ...(openocdFlashPreset ? { openocdFlashPreset } : {})
    };
}

// Windows instance IDs turn spaces in USB serials into "_"; other accepted serial characters are kept. The
// Windows inventory reads the exact descriptor from the hub for such serials when it can.
function trustedSerial(device, family = "") {
    const serial = device?.serial || "";
    if (family === "jlink" || device?.serialSource !== "os-instance" || !serial.includes("_")) return serial;
    return device.descriptorSerial || "";
}

function serialMatches(device, serial) {
    if (!device.serial || !serial) return false;
    if (device.serial === serial) return true;
    return (
        device.serialSource === "os-instance" && device.serial.toUpperCase() === serial.replace(/ /g, "_").toUpperCase()
    );
}

function resolveProbeConnection(config, inventory = { devices: [], available: false }) {
    const profile = config.profile;
    const cmsisDapQuirk = normalizeCmsisDapQuirk(config.cmsisDapQuirk);
    const dapPowerDownOnExit = normalizeDapPowerDownOnExit(config.dapPowerDownOnExit);
    const openocdFlashPreset = normalizeOpenOcdFlashPreset(config.openocdFlashPreset);
    /** @type {ReturnType<typeof connectionIdentity> & {deviceId: string, selection: any, adapterSerial?: string, adapterBackend?: string, cmsisDapQuirk?: string, dapPowerDownOnExit?: boolean, openocdFlashPreset?: string, selectionIdentity?: any}} */
    const result = {
        ...connectionIdentity(config),
        ...(dapPowerDownOnExit ? { dapPowerDownOnExit: true } : {}),
        deviceId: "",
        selection: {
            probe: "explicit",
            transport: config.transport && config.transport !== "auto" ? "explicit" : "script-default"
        }
    };
    if (openocdFlashPreset && result.target) openOcdFlashPresetArgs(openocdFlashPreset, result.target);
    // stm32c5x/h5x/n6x.cfg shut OpenOCD down under HLA; report it before the session starts.
    const hla = profile
        ? profile.driver === "hla"
        : config.adapterFamily === "hla" || /(?:^|\/)stlink-hla\.cfg$/i.test(result.probe);
    if (hla && /(?:^|\/)stm32(?:c5|h5|n6)x\.cfg$/i.test(result.target))
        throw connectionError(
            "PROBE_HLA_UNSUPPORTED",
            `${result.target} cannot be debugged through an HLA adapter; use interface/stlink.cfg for ST-Link`,
            { target: result.target, probe: result.probe }
        );
    // Network, local and unverified adapters keep OpenOCD's own selection; an explicit serial is still passed.
    if (profile && ["tcp", "local", "unknown"].includes(profile.kind)) {
        const serial =
            profile.supportsSerial || profile.kind === "unknown"
                ? normalizeProbeSerial(result.probeSerial || profile.scriptSerial, profile.family)
                : "";
        return {
            ...result,
            probeSerial: serial,
            adapterSerial: serial,
            ...(profile.family === "cmsis-dap" && cmsisDapQuirk !== "auto" ? { cmsisDapQuirk } : {}),
            selectionIdentity: {
                kind: profile.kind,
                profile: profile.fingerprint,
                endpoint: profile.endpoint,
                serial,
                anonymous: profile.kind === "unknown" && !serial
            }
        };
    }
    const family = probeFamily(config);
    if (!family) return result;
    const label = profile?.label || { jlink: "J-Link", "cmsis-dap": "CMSIS-DAP", stlink: "ST-Link" }[family] || family;
    const enforceable = profile?.supportsSerial !== false;
    // A changed interface profile makes the remembered device a stale hint, not a selection.
    const remembered =
        [1, 2, 3].includes(config.successfulConnection?.version) &&
        (!config.successfulConnection.profile ||
            !profile ||
            config.successfulConnection.profile === profile.fingerprint)
            ? config.successfulConnection
            : null;
    // The picked probe would have been selected had the interface configuration not changed.
    const profileChanged =
        !remembered &&
        [1, 2, 3].includes(config.successfulConnection?.version) &&
        (!!config.successfulConnection.probeSerial ||
            (config.successfulConnection.source === "user" && !!config.successfulConnection.deviceId)) &&
        config.successfulConnection.probe === result.probe;
    result.selection = { probe: "explicit", transport: result.selection.transport };
    if (!enforceable) result.probeSerial = "";
    if (enforceable && !result.probeSerial && profile?.scriptSerial) {
        result.probeSerial = normalizeProbeSerial(profile.scriptSerial, family);
        result.selection.probe = "script";
    }
    if (enforceable && !result.probeSerial && remembered?.probe === result.probe && remembered.probeSerial) {
        result.probeSerial = normalizeProbeSerial(remembered.probeSerial, family);
        result.selection.probe = "remembered";
    }
    const devices = inventory.available
        ? inventory.devices.filter(
              (device) =>
                  device.family === family &&
                  matchesUsbIds(device, profile?.vidPid) &&
                  (!profile?.product || (device.product || device.name) === profile.product)
          )
        : [];
    if (!result.probeSerial && devices.length > 1)
        throw Object.assign(
            connectionError(
                "PROBE_SELECTION_REQUIRED",
                profileChanged
                    ? `The ${label} interface configuration changed since the probe was picked; pick it again`
                    : `Cannot select a unique ${label} from current USB inventory`,
                {
                    devices,
                    inventoryAvailable: inventory.available,
                    notes: inventory.notes || [],
                    ...(profileChanged ? { rememberedProfileChanged: true } : {})
                }
            ),
            profileChanged ? { i18nKey: "probe.rememberedProfileChanged" } : {}
        );
    if (!result.probeSerial && devices.length === 1) {
        result.probeSerial = devices[0].serial || "";
        result.selection.probe = "unique-device";
    }
    // Nothing visible to the OS query: OpenOCD applies the interface script's own device selection.
    if (!result.probeSerial && !devices.length) result.selection.probe = "script-default";
    const matches =
        result.selection.probe === "unique-device"
            ? devices
            : devices.filter((device) => serialMatches(device, result.probeSerial));
    if (matches.length > 1)
        throw connectionError(
            "PROBE_IDENTITY_AMBIGUOUS",
            `Multiple physical ${label} probes have the selected serial number`,
            {
                devices: matches
            }
        );
    const remembering = result.selection.probe === "remembered";
    // A remembered probe is never replaced. Other serials are reported absent only when USB descriptors (or
    // the reserved J-Link/ST-Link IDs) prove it; Windows aliases leave enforcement to OpenOCD. An inventory
    // that skipped unreadable devices proves nothing absent, so the serial is passed for OpenOCD to enforce.
    const complete = inventory.available && !inventory.partial;
    const saved = config.successfulConnection;
    const pickedDeviceId =
        !config.probeSerial &&
        !profile?.scriptSerial &&
        saved?.source === "user" &&
        saved.probe === result.probe &&
        !saved.probeSerial
            ? saved.deviceId
            : "";
    if (pickedDeviceId && profileChanged)
        throw Object.assign(
            connectionError("PROBE_SELECTION_REQUIRED", `The picked ${label} interface configuration changed`, {
                rememberedProfileChanged: true,
                deviceId: pickedDeviceId,
                devices
            }),
            { i18nKey: "probe.rememberedProfileChanged" }
        );
    if (pickedDeviceId && (!complete || matches[0]?.id !== pickedDeviceId))
        throw connectionError(
            complete ? "PROBE_SELECTED_NOT_FOUND" : "PROBE_IDENTITY_UNVERIFIED",
            `Cannot verify the picked ${label} USB device`,
            { remembered: true, deviceId: pickedDeviceId, devices }
        );
    const provesAbsence = devices.length
        ? devices.every((device) => device.serial && (family === "jlink" || device.serialSource !== "os-instance"))
        : ["jlink", "stlink"].includes(family);
    if (result.probeSerial && complete && !matches.length && (remembering || provesAbsence))
        throw Object.assign(
            connectionError(
                "PROBE_SELECTED_NOT_FOUND",
                remembering
                    ? `The picked ${label} (${result.probeSerial}) is not present; no other device will be selected automatically`
                    : `The selected ${label} is not present; no other device will be selected`,
                { probeSerial: result.probeSerial, remembered: remembering, devices }
            ),
            {
                i18nKey: remembering ? "probe.rememberedNotFound" : "probe.selectedNotFound",
                i18nParams: { label, serial: result.probeSerial }
            }
        );
    if (result.probeSerial && !matches.length) result.selection.inventory = "unconfirmed";
    if (family === "jlink" && result.transport === "auto") {
        if (isKnownCortexM(result.target)) {
            result.transport = "swd";
            result.selection.transport = "cortex-m";
        } else {
            result.selection.transport = "script-default";
        }
    }
    const selected = matches.length === 1 ? matches[0] : null;
    // Automatic selections only trust serials that are exact USB descriptor strings. Without inventory, a
    // remembered serial is still passed so OpenOCD cannot open another probe.
    const automatic = result.selection.probe === "unique-device" || (remembering && !!selected);
    const exactSerial = !enforceable ? "" : automatic ? trustedSerial(selected, family) : result.probeSerial;
    // A unique Windows device needs no serial filter; its OS alias is only a selection hint.
    const windowsAlias = selected?.serialSource === "os-instance" && family !== "jlink";
    result.adapterSerial = result.selection.probe === "unique-device" && windowsAlias ? "" : exactSerial;
    if (devices.length > 1 && !result.adapterSerial)
        throw connectionError(
            "PROBE_SELECTION_REQUIRED",
            `Cannot select one of several ${label} probes without an exact USB serial`,
            { devices, inventoryAvailable: inventory.available, notes: inventory.notes || [] }
        );
    const anonymous = !exactSerial;
    result.deviceId = selected?.id || "";
    // OpenOCD's automatic CMSIS-DAP backend scans for a libusb bulk interface before it falls back to HID.
    // A Windows device with an HID interface and no WinUSB/libusb one can only be opened through HID.
    if (family === "cmsis-dap" && profile?.backend === "auto" && windowsHidOnly(selected))
        result.adapterBackend = "hid";
    if (family === "cmsis-dap" && cmsisDapQuirk !== "auto") result.cmsisDapQuirk = cmsisDapQuirk;
    // Without a serial filter OpenOCD may open a probe the partial inventory skipped, so the visible
    // attachment cannot authorize writes.
    result.selectionIdentity = {
        kind: "usb",
        family,
        deviceId: result.deviceId,
        attachmentId: anonymous && complete ? String(selected?.attachmentId || "") : "",
        serial: exactSerial,
        anonymous,
        profile: profile?.fingerprint || ""
    };
    return result;
}

function windowsHidOnly(device) {
    const services = (device?.interfaces || []).map((item) => String(item.service || "").toLowerCase());
    return (
        services.includes("hidusb") && !services.some((service) => ["winusb", "libusbk", "libusb0"].includes(service))
    );
}

// Only targets already recognized by autoDetect; do not infer architecture from a probe's name.
function isKnownCortexM(target) {
    if (boardArch(target) === "arm") return true;
    if (/^(?:artery|gigadevice|geehy|wch)\//.test(target)) return targetArch(target) === "arm";
    return /^(?:stm32(?:c[05]|f[012347]|g[04]|h(?:5|7(?:rs)?)|l[0145]|n6|u[035]|wba[256]?|wb|wl)x?|geehy\/apm32f[014]x|gd32e23x|nordic\/nrf5[12]|rp2040|ti\/mspm0|silabs\/xg2[1345689]|holtek\/ht32f4x|numicro|max326(?:50|55|60|62|66))\.cfg$/.test(
        target
    );
}

module.exports = {
    connectionError,
    normalizeProbeSerial,
    normalizeAdapterSpeed,
    normalizeCmsisDapQuirk,
    normalizeDapPowerDownOnExit,
    OPENOCD_FLASH_PRESETS,
    normalizeOpenOcdFlashPreset,
    openOcdFlashPresetArgs,
    isJlink,
    probeFamily,
    connectionIdentity,
    resolvedConnectionIdentity,
    assertWriteIdentity,
    canRememberWrite,
    hasVerifiedTargetIdentity,
    canExecuteOnVerifiedConnection,
    trustedSerial,
    resolveProbeConnection
};
