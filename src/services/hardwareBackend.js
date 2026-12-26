"use strict";

const { FLASH_CHIPS } = require("../hardware/native-flash-options");
const { HARDWARE_FEATURES: SPI_HARDWARE_FEATURES } = require("../backends/contract");
const { CACHE_KEYS } = require("../cacheKeys");

const UNSET_SETTING = Symbol("unset");

function readExplicitSetting(config, key) {
    if (!config) return undefined;
    if (typeof config.inspect === "function") {
        const info = config.inspect(key);
        if (info) {
            if (info.workspaceFolderValue !== undefined) return info.workspaceFolderValue;
            if (info.workspaceValue !== undefined) return info.workspaceValue;
            if (info.globalValue !== undefined) return info.globalValue;
            return undefined;
        }
    }
    if (typeof config.get === "function") {
        const value = config.get(key, UNSET_SETTING);
        return value === UNSET_SETTING ? undefined : value;
    }
    return undefined;
}

function configuredBackend(config, registry = null, workspaceState = null) {
    const explicit = readExplicitSetting(config, "backend");
    const saved = explicit === undefined ? workspaceState?.get?.(CACHE_KEYS.backend) : undefined;
    const raw = String(
        explicit !== undefined ? explicit : saved || config?.get?.("backend", "openocd") || "openocd"
    ).trim();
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
    fault: "backend.fault",
    externalFlash: "deployment.externalBackend"
});

// Legacy feature-key projection derived from contract.js (keeps "chip"/"fault" aliases for older callers).
const HARDWARE_FEATURES = Object.freeze([
    ...SPI_HARDWARE_FEATURES.filter(
        (feature) =>
            ![
                "variableWrite",
                "runtimeVariables",
                "flashVerify",
                "attachDebug",
                "multicoreDebug",
                "chipInfo",
                "faultRead",
                "targetScan"
            ].includes(feature)
    ),
    "chip",
    "fault"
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
    readExplicitSetting,
    configuredBackend,
    isProbeRsOptions,
    configuredNativeHelper,
    NATIVE_LIMITS,
    COMMAND_FEATURES,
    HARDWARE_FEATURES,
    FLASH_CHIPS,
    nativeFlashLimit
};
