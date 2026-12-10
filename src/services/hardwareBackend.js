"use strict";

const { FLASH_CHIPS } = require("../hardware/native-flash-options");

function configuredBackend(config, registry = null) {
    const raw = String(config?.get?.("backend", "openocd") || "openocd").trim();
    if (registry && typeof registry.get === "function") {
        const matched = registry.get(raw);
        if (matched && matched.activationMode === "workspace-selected") return matched.id;
        return registry.has?.("openocd")
            ? "openocd"
            : registry.listByActivationMode?.("workspace-selected")?.[0]?.id || "openocd";
    }
    return raw === "probe-rs" ? "probe-rs" : "openocd";
}

function isProbeRsOptions(options) {
    return (options?.backendId || options?.samplingBackend) === "probe-rs";
}

function configuredNativeHelper(config) {
    const value = config.inspect?.("probeRsNativePath")?.globalValue;
    return typeof value === "string" ? value.trim() : "";
}

const NATIVE_LIMITS = Object.freeze({
    dataBreakpoints: "backend.dataBreakpoints",
    rtos: "backend.rtos",
    targetControl: "backend.chip",
    fault: "backend.fault"
});

const HARDWARE_FEATURES = Object.freeze([
    "sampling",
    "variables",
    "peripherals",
    "rtt",
    "flash",
    "debug",
    "dataBreakpoints",
    "rtos",
    "chip",
    "targetControl",
    "fault",
    "autoDetect"
]);

function nativeFlashLimit(chip, _description, transport = "auto") {
    if (!String(chip || "").trim()) return "native.chipRequired";
    if (!["auto", "", "swd", "hla_swd", "dapdirect_swd"].includes(transport)) return "backend.flashSwd";
}

const COMMAND_FEATURES = {
    "mcu-vscode.startRtt": "rtt",
    "mcu-vscode.autoDetect": "autoDetect"
};

module.exports = {
    configuredBackend,
    isProbeRsOptions,
    configuredNativeHelper,
    NATIVE_LIMITS,
    COMMAND_FEATURES,
    HARDWARE_FEATURES,
    FLASH_CHIPS,
    nativeFlashLimit
};
