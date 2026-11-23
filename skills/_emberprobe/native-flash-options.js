"use strict";

const { normalizeAdapterSpeed } = require("./probe-connection");

const FLASH_CHIPS = new Map([
    ["STM32H750VB", "STM32H750VB"],
    ["STM32H750VBTx", "STM32H750VB"],
    ["STM32F407VG", "STM32F407VG"],
    ["STM32F407VGTx", "STM32F407VG"]
]);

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

function nativeFlashSpeed(config) {
    return normalizeAdapterSpeed(config.adapterSpeedKhz) || 1000;
}

module.exports = { FLASH_CHIPS, nativeFlashOptionsMatch, nativeFlashSpeed };
