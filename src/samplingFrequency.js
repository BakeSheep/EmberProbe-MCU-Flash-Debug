"use strict";

const DEFAULT_FREQUENCY_HZ = 30;
const MIN_FREQUENCY_HZ = 0.1;
const MAX_FREQUENCY_HZ = 200;
const XRDAP_MAX_FREQUENCY_HZ = 100000;
const OPENOCD_MAX_FREQUENCY_HZ = XRDAP_MAX_FREQUENCY_HZ;

function normalizeFrequencyHz(
    value,
    fallback = DEFAULT_FREQUENCY_HZ,
    maxHz = MAX_FREQUENCY_HZ,
    minHz = MIN_FREQUENCY_HZ
) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(maxHz, Math.max(minHz, Math.round(number * 10) / 10));
}

function intervalMsFromHz(value, maxHz = MAX_FREQUENCY_HZ, minHz = MIN_FREQUENCY_HZ) {
    return 1000 / normalizeFrequencyHz(value, DEFAULT_FREQUENCY_HZ, maxHz, minHz);
}

function clampSamplingIntervalMs(value, fallback, minMs = 5, maxMs = 10000) {
    const interval = Number(value);
    return Number.isFinite(interval) ? Math.min(maxMs, Math.max(minMs, interval)) : fallback;
}

const OPENOCD_SAMPLING_LIMITS = Object.freeze({
    minFrequencyHz: MIN_FREQUENCY_HZ,
    maxFrequencyHz: OPENOCD_MAX_FREQUENCY_HZ,
    minIntervalMs: 1000 / OPENOCD_MAX_FREQUENCY_HZ,
    maxIntervalMs: 10000,
    minClockKhz: 1000,
    maxClockKhz: 20000,
    clockStepKhz: 1000,
    supportsAdaptiveClock: true,
    supportsUnlimited: true
});

function clampIntervalForLimits(value, fallback, limits) {
    return clampSamplingIntervalMs(value, fallback, limits?.minIntervalMs ?? 5, limits?.maxIntervalMs ?? 10000);
}

function frequencyHzFromInterval(intervalMs, maxHz = MAX_FREQUENCY_HZ, minHz = MIN_FREQUENCY_HZ) {
    const interval = Number(intervalMs);
    return Number.isFinite(interval) && interval > 0
        ? normalizeFrequencyHz(1000 / interval, DEFAULT_FREQUENCY_HZ, maxHz, minHz)
        : DEFAULT_FREQUENCY_HZ;
}

function configuredFrequencyHz(configuration, maxHz = MAX_FREQUENCY_HZ) {
    return normalizeFrequencyHz(
        configuration.get("sampleFrequencyHz", DEFAULT_FREQUENCY_HZ),
        DEFAULT_FREQUENCY_HZ,
        maxHz
    );
}

module.exports = {
    DEFAULT_FREQUENCY_HZ,
    MIN_FREQUENCY_HZ,
    MAX_FREQUENCY_HZ,
    OPENOCD_MAX_FREQUENCY_HZ,
    OPENOCD_SAMPLING_LIMITS,
    XRDAP_MAX_FREQUENCY_HZ,
    normalizeFrequencyHz,
    intervalMsFromHz,
    clampSamplingIntervalMs,
    clampIntervalForLimits,
    frequencyHzFromInterval,
    configuredFrequencyHz
};
