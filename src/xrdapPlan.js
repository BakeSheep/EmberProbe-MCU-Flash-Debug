"use strict";

const { XRDAP_MIN_FREQUENCY_HZ } = require("./samplingFrequency");
const { SIDEBAR_INTERVAL_MS } = require("./services/multiRatePlan");

const MAX_XRDAP_ITEMS = 32;
const ALLOWED_SCALAR_SIZES = new Set([1, 2, 4, 8]);
const DEFAULT_UNLIMITED_PERIOD_US = 200;
const MIN_PERIOD_US = 10;
const MAX_PERIOD_US = 50000;

function isXrDapMemoryAp(ap) {
    return Number.isInteger(ap) && ap >= 0 && ap <= 255;
}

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

function* alignedReadChunks(address, size, ap) {
    let offset = 0;
    while (offset < size) {
        const at = address + offset;
        const remaining = size - offset;
        let chunkSize = 1;
        if (at % 4 === 0 && remaining >= 4) chunkSize = remaining >= 8 ? 8 : 4;
        else if (at % 2 === 0 && remaining >= 2) chunkSize = 2;
        yield { ap, size: chunkSize, addr: at, offset };
        offset += chunkSize;
    }
}

function compileXrDapPlan({
    graphItems = [],
    sidebarItems = [],
    ramSectionRanges = [],
    frequencyHz = 30,
    memoryAp = null,
    unlimited = false,
    unlimitedPeriodUs = DEFAULT_UNLIMITED_PERIOD_US
} = {}) {
    const byName = new Map();
    for (const item of [...sidebarItems, ...graphItems]) {
        if (!item?.name) return { supported: false, reason: "invalid_item" };
        if (item.runtimeLayout || item.runtimeExpanded || item.runtimeSeparateRead) {
            return { supported: false, reason: "runtime_object_not_supported" };
        }
        if (Number.isInteger(item.bitSize)) {
            return { supported: false, reason: "bitfield_not_supported" };
        }
        const composite = item.isComposite || item.compositeLayout;
        const size = Number(item.size);
        if (!Number.isSafeInteger(size) || size <= 0 || (!composite && !ALLOWED_SCALAR_SIZES.has(size))) {
            return { supported: false, reason: "unsupported_size" };
        }
        const addr = Number(item.address);
        if (!Number.isInteger(addr) || addr < 0 || addr + size > 0x100000000) {
            return { supported: false, reason: "invalid_address" };
        }
        const align = size === 8 ? 4 : size;
        if (!composite && addr % align !== 0) {
            return { supported: false, reason: "unaligned_address" };
        }
        if (!addressInRanges(addr, size, ramSectionRanges)) {
            return { supported: false, reason: "outside_ram_sections" };
        }
        const prev = byName.get(item.name);
        if (prev && prev.addr !== addr) {
            return { supported: false, reason: "conflicting_address" };
        }
        byName.set(item.name, { name: item.name, addr, size });
    }

    if (!byName.size) return { supported: false, reason: "empty_plan" };
    const items = [];
    const compositeSpans = [];
    for (const { name, addr, size } of byName.values()) {
        const first = items.length;
        for (const chunk of alignedReadChunks(addr, size, memoryAp)) {
            if (items.length === MAX_XRDAP_ITEMS) return { supported: false, reason: "too_many_items" };
            items.push({
                name,
                ap: chunk.ap,
                id: items.length,
                size: chunk.size,
                addr: chunk.addr,
                div: 1,
                phase: 0,
                hasPhase: 1
            });
        }
        if (items.length > first + 1) compositeSpans.push({ name, size, first, end: items.length });
    }
    if (!isXrDapMemoryAp(memoryAp)) return { supported: false, reason: "unknown_memory_ap" };

    const graphNameSet = new Set(graphItems.map((item) => item.name));
    const graphNames = [...graphNameSet];
    const sidebarNames = [...new Set(sidebarItems.map((item) => item.name))];
    const unlimitedActive = unlimited === true && graphNames.length > 0;
    let periodUs;
    if (unlimitedActive) {
        periodUs = clampPeriodUs(unlimitedPeriodUs, DEFAULT_UNLIMITED_PERIOD_US);
    } else if (graphNames.length > 0) {
        const hz = Number(frequencyHz) || 30;
        if (hz < XRDAP_MIN_FREQUENCY_HZ) return { supported: false, reason: "frequency_too_low" };
        periodUs = clampPeriodUs(1_000_000 / hz, 33333);
    } else {
        periodUs = MAX_PERIOD_US;
    }
    const sidebarDiv = Math.ceil((SIDEBAR_INTERVAL_MS * 1000) / periodUs);
    for (const item of items) if (!graphNameSet.has(item.name)) item.div = sidebarDiv;

    return {
        supported: true,
        items,
        compositeSpans,
        graphNames,
        sidebarNames,
        periodUs,
        unlimitedActive
    };
}

function isXrDapProbeCandidate(probeInfo = {}) {
    const vid = String(probeInfo?.vid || "").toLowerCase();
    const pid = String(probeInfo?.pid || "").toLowerCase();
    if (vid === "1d50" && pid === "6199") return true;
    const serial = String(probeInfo?.serial || "");
    if (/^XRobot-XRDAP-/i.test(serial)) return true;
    const name = String(probeInfo?.name || "");
    if (/\bXR-DAP\b/i.test(name)) return true;
    const host = String(probeInfo?.host || "");
    if (/^xrdap-[0-9a-f]+\.local(?::\d+)?$/i.test(host) || /:3241$/.test(host)) return true;
    return false;
}

module.exports = {
    MAX_XRDAP_ITEMS,
    DEFAULT_UNLIMITED_PERIOD_US,
    alignedReadChunks,
    compileXrDapPlan,
    isXrDapMemoryAp,
    isXrDapProbeCandidate
};
