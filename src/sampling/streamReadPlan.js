"use strict";

const { SIDEBAR_INTERVAL_MS } = require("../services/multiRatePlan");

const DEFAULT_UNLIMITED_PERIOD_US = 200;
const MIN_PERIOD_US = 10;
const MAX_PERIOD_US = 10_000_000;
const SIDEBAR_PERIOD_US = SIDEBAR_INTERVAL_MS * 1000;

function clampPeriodUs(value, fallback = DEFAULT_UNLIMITED_PERIOD_US) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(MAX_PERIOD_US, Math.max(MIN_PERIOD_US, Math.round(num)));
}

function addressInRanges(address, size, ramSectionRanges) {
    if (!Array.isArray(ramSectionRanges) || !ramSectionRanges.length) return true;
    const end = address + size;
    return ramSectionRanges.some(
        (range) =>
            range &&
            Number.isFinite(range.start) &&
            Number.isFinite(range.end) &&
            address >= range.start &&
            end <= range.end
    );
}

/**
 * Splits `[address, address + size)` into naturally aligned 1/2/4/(optional 8)-byte chunks.
 * @param {number} address
 * @param {number} size
 * @param {number} ap
 * @param {number} [maxWidth]
 */
function* alignedReadChunks(address, size, ap, maxWidth = 8) {
    let offset = 0;
    while (offset < size) {
        const at = address + offset;
        const remaining = size - offset;
        let chunkSize = 1;
        if (at % 4 === 0 && remaining >= 4) chunkSize = remaining >= 8 && maxWidth === 8 ? 8 : 4;
        else if (at % 2 === 0 && remaining >= 2) chunkSize = 2;
        yield { ap, size: chunkSize, addr: at, offset };
        offset += chunkSize;
    }
}

/**
 * Merges overlapping static watch address ranges into contiguous spans.
 * @template {{ address: number, size: number }} T
 * @param {T[]} watches
 * @returns {Array<{ start: number, end: number, watches: T[] }>}
 */
function mergeOverlappingRanges(watches) {
    const groups = [];
    const sorted = [...watches].sort((left, right) => left.address - right.address);
    for (const watch of sorted) {
        const end = watch.address + watch.size;
        const previous = groups.at(-1);
        if (previous && watch.address < previous.end) {
            previous.end = Math.max(previous.end, end);
            previous.watches.push(watch);
        } else {
            groups.push({ start: watch.address, end, watches: [watch] });
        }
    }
    return groups;
}

function gcd(a, b) {
    while (b) {
        const remainder = a % b;
        a = b;
        b = remainder;
    }
    return a;
}

function subscriptionTiming(hz, hasGraph, hasSidebar, unlimited, unlimitedPeriodUs = DEFAULT_UNLIMITED_PERIOD_US) {
    if (!hasGraph) return { periodUs: SIDEBAR_PERIOD_US, graphDiv: 1, sidebarDiv: 1 };
    const sidebarHz = 1000 / SIDEBAR_INTERVAL_MS;
    if (!unlimited && hasSidebar && hz < sidebarHz) {
        const graphTenths = Math.max(1, Math.round(hz * 10));
        const sidebarTenths = Math.round(sidebarHz * 10);
        const common = gcd(graphTenths, sidebarTenths);
        const sidebarDiv = graphTenths / common;
        return {
            periodUs: clampPeriodUs(SIDEBAR_PERIOD_US / sidebarDiv),
            graphDiv: sidebarTenths / common,
            sidebarDiv
        };
    }
    const periodUs = unlimited ? clampPeriodUs(unlimitedPeriodUs) : clampPeriodUs(1_000_000 / hz, 33333);
    return { periodUs, graphDiv: 1, sidebarDiv: Math.ceil(SIDEBAR_PERIOD_US / periodUs) };
}

module.exports = {
    DEFAULT_UNLIMITED_PERIOD_US,
    MIN_PERIOD_US,
    MAX_PERIOD_US,
    SIDEBAR_PERIOD_US,
    clampPeriodUs,
    addressInRanges,
    alignedReadChunks,
    mergeOverlappingRanges,
    gcd,
    subscriptionTiming
};
