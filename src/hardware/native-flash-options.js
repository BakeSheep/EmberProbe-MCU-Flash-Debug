"use strict";

const { normalizeAdapterSpeed } = require("./probeConnection");
const flashTargets = require("./native-flash-targets.json");

const FLASH_CHIPS = new Map(
    flashTargets.flatMap(({ chips, aliases }) => [
        ...chips.map((chip) => /** @type {[string, string]} */ ([chip, chip])),
        ...Object.entries(aliases || {})
    ])
);
const FLASH_LAYOUTS = new Map(
    flashTargets.flatMap(({ chips, kib, algorithm }) =>
        chips.map(
            (chip) =>
                /** @type {[string, { capacity: number, algorithm: string }]} */ ([
                    chip,
                    { capacity: kib * 1024, algorithm }
                ])
        )
    )
);

const TARGET_NAME = /^[A-Za-z0-9_.+-]{1,128}$/;

function normalizeNativeFlashChip(chip, hasCustomTarget = false) {
    const trimmed = String(chip || "").trim();
    if (!trimmed || !TARGET_NAME.test(trimmed)) return "";
    return hasCustomTarget ? trimmed : FLASH_CHIPS.get(trimmed) || trimmed;
}

function nativeFlashOptionsMatch(config, params, family) {
    const customTarget = Boolean(config.probeRsTargetDescription);
    const target = normalizeNativeFlashChip(config.probeRsChip, customTarget);
    return (
        !!target &&
        !params.openocd &&
        !params.executable &&
        (!params.target || normalizeNativeFlashChip(params.target, customTarget) === target) &&
        (!params.probe || params.probe === config.debugger) &&
        (!params.transport || ["auto", "swd", config.transport].includes(params.transport)) &&
        (!params.adapterSpeedKhz || params.adapterSpeedKhz === nativeFlashSpeed(config, family))
    );
}

const NATIVE_FLASH_SPEED_KHZ = Object.freeze({
    stlink: 8000,
    jlink: 8000,
    "cmsis-dap": 4000
});

function inferProbeFamily(config, family) {
    if (family) return family;
    if (config?.selectedProbe?.family) return config.selectedProbe.family;
    const probe = String(config?.debugger || "").toLowerCase();
    if (/stlink|st-link/.test(probe)) return "stlink";
    if (/jlink|j-link/.test(probe)) return "jlink";
    if (/cmsis-dap|daplink/.test(probe)) return "cmsis-dap";
    return "";
}

function nativeFlashSpeed(config, family) {
    return (
        normalizeAdapterSpeed(config?.adapterSpeedKhz) ||
        NATIVE_FLASH_SPEED_KHZ[inferProbeFamily(config, family)] ||
        4000
    );
}

module.exports = {
    FLASH_CHIPS,
    FLASH_LAYOUTS,
    normalizeNativeFlashChip,
    nativeFlashOptionsMatch,
    nativeFlashSpeed
};
