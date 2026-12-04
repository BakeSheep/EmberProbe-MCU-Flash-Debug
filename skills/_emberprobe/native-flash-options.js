"use strict";

const { normalizeAdapterSpeed } = require("./probe-connection");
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

function nativeFlashOptionsMatch(config, params) {
    const target = FLASH_CHIPS.get(config.probeRsChip);
    return (
        !!target &&
        !params.openocd &&
        !params.executable &&
        (!params.target || FLASH_CHIPS.get(params.target) === target) &&
        (!params.probe || params.probe === config.debugger) &&
        (!params.transport || ["auto", "swd", config.transport].includes(params.transport)) &&
        (!params.adapterSpeedKhz || params.adapterSpeedKhz === nativeFlashSpeed(config))
    );
}

const NATIVE_FLASH_SPEED_KHZ = Object.freeze({
    stlink: 8000,
    jlink: 8000,
    "cmsis-dap": 4000
});

function inferProbeFamily(config, family) {
    if (family) return family;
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

module.exports = { FLASH_CHIPS, FLASH_LAYOUTS, nativeFlashOptionsMatch, nativeFlashSpeed };
