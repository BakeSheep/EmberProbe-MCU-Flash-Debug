"use strict";

const { MAX_COMPOSITE_BYTES } = require("./dwarf/layoutLimits");
const { SIDEBAR_INTERVAL_MS } = require("./services/multiRatePlan");

const MAX_XRDAP_ITEMS = 32;
const ALLOWED_SCALAR_SIZES = new Set([1, 2, 4, 8]);
const DEFAULT_UNLIMITED_PERIOD_US = 200;
const MIN_PERIOD_US = 10;
const MAX_PERIOD_US = 10_000_000;
const SIDEBAR_PERIOD_US = SIDEBAR_INTERVAL_MS * 1000;
const unsupported = (reason) => ({ supported: /** @type {const} */ (false), reason });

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

function gcd(a, b) {
    while (b) {
        const remainder = a % b;
        a = b;
        b = remainder;
    }
    return a;
}

function subscriptionTiming(hz, hasGraph, hasSidebar, unlimited, unlimitedPeriodUs) {
    if (!hasGraph) return { periodUs: SIDEBAR_PERIOD_US, graphDiv: 1, sidebarDiv: 1 };
    const sidebarHz = 1000 / SIDEBAR_INTERVAL_MS;
    if (!unlimited && hasSidebar && hz < sidebarHz) {
        // Frequencies are specified in tenths of a hertz. Use a base tick that services both rates.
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

// Compile the union of overlapping ranges. Each chunk records a common divisor of its consumers'
// rates so a whole logical value can always be assembled from one probe frame.
function planChunks(watches, memoryAp, maxItems, maxWidth) {
    const groups = [];
    const sorted = [...watches].sort((left, right) => left.address - right.address);
    for (const watch of sorted) {
        const end = watch.address + watch.size;
        const previous = groups.at(-1);
        if (previous && watch.address < previous.end) {
            previous.end = Math.max(previous.end, end);
            previous.watches.push(watch);
        } else groups.push({ start: watch.address, end, watches: [watch] });
    }

    const items = [];
    const reads = [];
    for (const group of groups) {
        const groupStart = items.length;
        for (const chunk of alignedReadChunks(group.start, group.end - group.start, memoryAp, maxWidth)) {
            if (items.length === maxItems) return null;
            items.push({
                ap: chunk.ap,
                id: items.length,
                size: chunk.size,
                addr: chunk.addr,
                div: 0,
                phase: 0,
                hasPhase: 1
            });
        }
        for (const watch of group.watches) {
            const endAddress = watch.address + watch.size;
            const first = items.findIndex(
                (item, index) => index >= groupStart && item.addr + item.size > watch.address
            );
            let end = first;
            const div = gcd(watch.graphDiv, watch.sidebarDiv);
            while (end < items.length && items[end].addr < endAddress) {
                const item = items[end++];
                item.name ??= watch.name;
                item.div = gcd(item.div, div);
            }
            reads.push({ ...watch, first, end, offset: watch.address - items[first].addr });
        }
    }
    return { items, reads };
}

function compileXrDapPlan({
    graphItems = [],
    sidebarItems = [],
    ramSectionRanges = [],
    frequencyHz = 30,
    memoryAp = null,
    unlimited = false,
    unlimitedPeriodUs = DEFAULT_UNLIMITED_PERIOD_US,
    maxItems = MAX_XRDAP_ITEMS,
    maxWidth = 8
} = {}) {
    const graphNameSet = new Set(graphItems.map((item) => item?.name));
    const sidebarNameSet = new Set(sidebarItems.map((item) => item?.name));
    const byName = new Map();
    for (const item of [...graphItems, ...sidebarItems]) {
        if (!item?.name) return unsupported("invalid_item");
        const runtime = !!item.runtimeLayout;
        const composite = item.isComposite || item.compositeLayout || Number.isInteger(item.bitSize);
        const size = Number(item.size);
        if (
            !Number.isSafeInteger(size) ||
            size <= 0 ||
            size > MAX_COMPOSITE_BYTES ||
            (!runtime && !composite && !ALLOWED_SCALAR_SIZES.has(size))
        ) {
            return unsupported("unsupported_size");
        }
        const address = Number(item.address);
        if (!Number.isInteger(address) || address < 0 || address + size > 0x100000000) {
            return unsupported("invalid_address");
        }
        const align = size === 8 ? 4 : size;
        if (!runtime && !composite && address % align !== 0) {
            return unsupported("unaligned_address");
        }
        if (!runtime && !addressInRanges(address, size, ramSectionRanges)) {
            return unsupported("outside_ram_sections");
        }
        const prev = byName.get(item.name);
        if (prev && prev.address !== address) {
            return unsupported("conflicting_address");
        }
        if (!prev || size > prev.size || (runtime && !prev.runtimeLayout)) {
            byName.set(item.name, { ...item, address, size });
        }
    }

    if (!byName.size) return unsupported("empty_plan");
    if (!isXrDapMemoryAp(memoryAp)) return unsupported("unknown_memory_ap");

    const graphNames = [...graphNameSet];
    const sidebarNames = [...sidebarNameSet];
    const hz = Number(frequencyHz) || 30;
    const timing = subscriptionTiming(hz, graphNames.length, sidebarNames.length, unlimited, unlimitedPeriodUs);
    const hardware = [];
    const hostItems = [];
    let compiled = { items: [], reads: [] };
    for (const watch of byName.values()) {
        if (!watch.runtimeLayout && !watch.runtimeExpanded && !watch.runtimeSeparateRead) {
            const scheduled = {
                name: watch.name,
                address: watch.address,
                size: watch.size,
                graphDiv: graphNameSet.has(watch.name) ? timing.graphDiv : 0,
                sidebarDiv: sidebarNameSet.has(watch.name) ? timing.sidebarDiv : 0
            };
            const next = planChunks([...hardware, scheduled], memoryAp, maxItems, maxWidth);
            if (next) {
                hardware.push(scheduled);
                compiled = next;
                continue;
            }
        }
        hostItems.push(watch);
    }

    return {
        supported: /** @type {const} */ (true),
        ...compiled,
        hostItems,
        graphNames,
        sidebarNames,
        periodUs: timing.periodUs,
        graphPeriodMs: 1000 / hz,
        unlimitedActive: unlimited === true && hardware.some((watch) => watch.graphDiv > 0)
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
