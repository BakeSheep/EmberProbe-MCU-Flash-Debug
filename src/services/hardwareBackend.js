"use strict";

function configuredBackend(config) {
    return config.get("backend", "openocd") === "probe-rs" ? "probe-rs" : "openocd";
}

const NATIVE_LIMITS = Object.freeze({
    dataBreakpoints: "backend.dataBreakpoints",
    rtos: "backend.rtos",
    targetControl: "backend.chip",
    fault: "backend.fault",
    autoDetect: "backend.autoDetect"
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

const FLASH_CHIPS = new Map([
    ["STM32H750VB", "STM32H750VB"],
    ["STM32H750VBTx", "STM32H750VB"],
    ["STM32F407VG", "STM32F407VG"],
    ["STM32F407VGTx", "STM32F407VG"]
]);

function nativeFlashLimit(chip, description, transport = "auto") {
    if (!chip) return "native.chipRequired";
    if (!FLASH_CHIPS.has(chip) || description) return "backend.flash";
    if (!["auto", "", "swd", "hla_swd", "dapdirect_swd"].includes(transport)) return "backend.flashSwd";
}

const COMMAND_FEATURES = {
    "mcu-vscode.download": "flash",
    "mcu-vscode.debug": "debug",
    "mcu-vscode.attachDebug": "debug",
    "mcu-vscode.startRtt": "rtt",
    "mcu-vscode.autoDetect": "autoDetect"
};

module.exports = {
    configuredBackend,
    NATIVE_LIMITS,
    COMMAND_FEATURES,
    HARDWARE_FEATURES,
    FLASH_CHIPS,
    nativeFlashLimit
};
