"use strict";

const { probeFamily } = require("./probe-connection");

const CMSIS_DAP_V2_SAMPLING_LADDER_KHZ = Object.freeze([2000, 4000, 8000, 12000]);
const CMSIS_DAP_HID_SAMPLING_LADDER_KHZ = Object.freeze([2000, 4000]);

const SAMPLING_SPEED_LADDERS_KHZ = Object.freeze({
    stlink: Object.freeze([2000, 4000, 8000, 12000, 24000]),
    jlink: Object.freeze([2000, 4000, 8000, 12000, 15000, 20000, 24000]),
    "cmsis-dap": CMSIS_DAP_V2_SAMPLING_LADDER_KHZ,
    ftdi: Object.freeze([2000, 4000, 8000, 12000, 15000]),
    xds110: Object.freeze([2000, 4000, 8000, 12000, 14000]),
    nulink: Object.freeze([2000, 4000, 8000, 12000])
});
const DEFAULT_SPEED_LADDER_KHZ = Object.freeze([2000, 4000, 8000, 12000]);
const SAFE_RECOVERY_FLOOR_KHZ = Object.freeze([2000, 1000]);
const ADAPTER_SPEED_ERROR = "Unable to set adapter speed";

// A single 4-byte CPUID read taking >= 3 ms or jittering >= 2 ms indicates a transport-RTT-bound
// link (e.g. a USB-dongle wireless debugger) where raising SWD clock risks instability without real gain.
const HIGH_RTT_CPUID_MEDIAN_MS = 3;
const HIGH_RTT_CPUID_JITTER_MS = 2;
const HIGH_RTT_CPUID_US = HIGH_RTT_CPUID_MEDIAN_MS * 1000;

/** @param {Record<string, any>} [connection] */
function isTcpBackend(connection = {}) {
    return (
        connection.backendKind === "tcp" ||
        connection.profile?.kind === "tcp" ||
        connection.profile?.backend === "tcp" ||
        connection.selectionIdentity?.kind === "tcp"
    );
}

/**
 * @param {Record<string, any>} [connection]
 * @param {"v2" | "hid" | null} [observedBackend]
 */
function isCmsisDapHid(connection = {}, observedBackend = null) {
    if (probeFamily(connection) !== "cmsis-dap") return false;
    if (connection.adapterBackend === "hid" || connection.profile?.backend === "hid") return true;
    if (connection.adapterBackend === "usb_bulk" || connection.profile?.backend === "usb_bulk") return false;
    return observedBackend === "hid";
}

const CMSIS_DAP_V2_OPEN_FAILURE =
    /\b(?:could not (?:find current configuration|set configuration)|unable to allocate (?:memory|USB transfer|CMSIS-DAP (?:pending )?packet buffer))\b|\bError\s*:\s*could not claim interface\b/i;

/**
 * Infers the negotiated CMSIS-DAP USB backend from OpenOCD startup logs.
 * Returns "v2" when OpenOCD selects CMSIS-DAPv2 bulk, clears a tentative "v2" if bulk open fails
 * before interface initialization (allowing auto fallback to HID), returns "hid" when Interface
 * Initialised is seen without an active v2 backend, or keeps the current state otherwise.
 * @param {string} line
 * @param {"v2" | "hid" | null} [current]
 * @returns {"v2" | "hid" | null}
 */
function detectCmsisDapBackendFromLog(line, current = null) {
    const text = String(line || "");
    if (/\bUsing CMSIS-DAPv2 interface\b/i.test(text) && !/\bwith wrong class\b/i.test(text)) return "v2";
    if (current === "v2" && CMSIS_DAP_V2_OPEN_FAILURE.test(text)) return null;
    if (current !== "v2" && /\bCMSIS-DAP:\s*Interface Initialised\b/i.test(text)) return "hid";
    return current;
}

/**
 * @param {Record<string, any>} [options]
 * @param {"v2" | "hid" | null} [observedCmsisDapBackend]
 */
function resolveSamplingSpeedLadder(options = {}, observedCmsisDapBackend = null) {
    if (isTcpBackend(options)) return Object.freeze([]);
    const family = probeFamily(options);
    if (family === "cmsis-dap") {
        return isCmsisDapHid(options, observedCmsisDapBackend)
            ? CMSIS_DAP_HID_SAMPLING_LADDER_KHZ
            : CMSIS_DAP_V2_SAMPLING_LADDER_KHZ;
    }
    return SAMPLING_SPEED_LADDERS_KHZ[family] || DEFAULT_SPEED_LADDER_KHZ;
}

/** @param {Record<string, any>} [options] */
function allowMidpointRefinement(options = {}) {
    return probeFamily(options) !== "cmsis-dap";
}

module.exports = {
    CMSIS_DAP_V2_SAMPLING_LADDER_KHZ,
    CMSIS_DAP_HID_SAMPLING_LADDER_KHZ,
    SAMPLING_SPEED_LADDERS_KHZ,
    DEFAULT_SPEED_LADDER_KHZ,
    SAFE_RECOVERY_FLOOR_KHZ,
    ADAPTER_SPEED_ERROR,
    HIGH_RTT_CPUID_MEDIAN_MS,
    HIGH_RTT_CPUID_JITTER_MS,
    HIGH_RTT_CPUID_US,
    isTcpBackend,
    isCmsisDapHid,
    detectCmsisDapBackendFromLog,
    resolveSamplingSpeedLadder,
    allowMidpointRefinement
};
