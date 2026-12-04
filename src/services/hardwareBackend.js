"use strict";

const { FLASH_CHIPS } = require("../../skills/_emberprobe/native-flash-options");

function configuredBackend(config) {
    return config.get("backend", "openocd") === "probe-rs" ? "probe-rs" : "openocd";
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

function nativeFlashLimit(chip, description, transport = "auto") {
    if (!chip) return "native.chipRequired";
    if (description) return "backend.flashCustomTarget";
    if (!FLASH_CHIPS.has(chip)) return "backend.flash";
    if (!["auto", "", "swd", "hla_swd", "dapdirect_swd"].includes(transport)) return "backend.flashSwd";
}

const COMMAND_FEATURES = {
    "mcu-vscode.startRtt": "rtt",
    "mcu-vscode.autoDetect": "autoDetect"
};

module.exports = {
    configuredBackend,
    configuredNativeHelper,
    NATIVE_LIMITS,
    COMMAND_FEATURES,
    HARDWARE_FEATURES,
    FLASH_CHIPS,
    nativeFlashLimit
};
