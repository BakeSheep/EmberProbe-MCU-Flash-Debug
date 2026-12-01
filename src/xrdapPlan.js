"use strict";

const MAX_XRDAP_ITEMS = 32;
const ALLOWED_SCALAR_SIZES = new Set([1, 2, 4, 8]);
const DEFAULT_UNLIMITED_PERIOD_US = 200;
const MIN_PERIOD_US = 10;
const MAX_PERIOD_US = 50000;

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

function compileXrDapPlan({
    graphItems = [],
    sidebarItems = [],
    ramSectionRanges = [],
    frequencyHz = 30,
    unlimited = false,
    unlimitedPeriodUs = DEFAULT_UNLIMITED_PERIOD_US
} = {}) {
    const byName = new Map();
    for (const item of [...sidebarItems, ...graphItems]) {
        if (!item?.name) return { supported: false, reason: "invalid_item" };
        if (item.isComposite || item.compositeLayout) {
            return { supported: false, reason: "composite_not_supported" };
        }
        if (item.runtimeLayout || item.runtimeExpanded || item.runtimeSeparateRead) {
            return { supported: false, reason: "runtime_object_not_supported" };
        }
        if (Number.isInteger(item.bitSize)) {
            return { supported: false, reason: "bitfield_not_supported" };
        }
        const size = Number(item.size);
        if (!ALLOWED_SCALAR_SIZES.has(size)) {
            return { supported: false, reason: "unsupported_size" };
        }
        const addr = Number(item.address);
        if (!Number.isInteger(addr) || addr < 0 || addr > 0xffffffff) {
            return { supported: false, reason: "invalid_address" };
        }
        const align = size === 8 ? 4 : size;
        if (addr % align !== 0) {
            return { supported: false, reason: "unaligned_address" };
        }
        if (!addressInRanges(addr, size, ramSectionRanges)) {
            return { supported: false, reason: "outside_ram_sections" };
        }
        const prev = byName.get(item.name);
        if (prev && prev.addr !== addr) {
            return { supported: false, reason: "conflicting_address" };
        }
        byName.set(item.name, {
            name: item.name,
            ap: 0,
            id: prev ? prev.id : byName.size,
            size,
            addr: addr >>> 0,
            div: 1,
            phase: 0,
            hasPhase: 1
        });
    }

    const items = [...byName.values()];
    if (!items.length) return { supported: false, reason: "empty_plan" };
    if (items.length > MAX_XRDAP_ITEMS) {
        return { supported: false, reason: "too_many_items" };
    }

    const graphNames = [...new Set(graphItems.map((item) => item.name))];
    const sidebarNames = [...new Set(sidebarItems.map((item) => item.name))];
    const unlimitedActive = unlimited === true && graphNames.length > 0;
    let periodUs;
    if (unlimitedActive) {
        periodUs = clampPeriodUs(unlimitedPeriodUs, DEFAULT_UNLIMITED_PERIOD_US);
    } else if (graphNames.length > 0) {
        const hz = Math.max(0.1, Number(frequencyHz) || 30);
        periodUs = clampPeriodUs(1_000_000 / hz, 33333);
    } else {
        periodUs = MAX_PERIOD_US;
    }

    return {
        supported: true,
        items,
        graphNames,
        sidebarNames,
        periodUs,
        unlimitedActive
    };
}

function isXrDapProbeCandidate(probeInfo = {}, options = {}) {
    if (typeof options.xrdapSpec === "string" && options.xrdapSpec.trim()) return true;
    const vid = String(probeInfo?.vid || "").toLowerCase();
    const pid = String(probeInfo?.pid || "").toLowerCase();
    if (vid === "1d50" && pid === "6199") return true;
    const serial = String(probeInfo?.serial || "");
    if (/^XRobot-XRDAP-/i.test(serial)) return true;
    const name = String(probeInfo?.name || "");
    if (/\bXR-DAP\b/i.test(name)) return true;
    const host = String(options.tcpHost || probeInfo?.host || "");
    if (/^xrdap-[0-9a-f]+\.local(?::\d+)?$/i.test(host) || /:3241$/.test(host)) return true;
    return false;
}

function buildXrDapSpecFromProbe(probeInfo = {}, options = {}) {
    if (typeof options.xrdapSpec === "string" && options.xrdapSpec.trim()) {
        return options.xrdapSpec.trim();
    }
    const serial = String(probeInfo?.serial || "").trim();
    if (/^XRobot-XRDAP-/i.test(serial)) return `usb:${serial}`;
    const host = String(options.tcpHost || probeInfo?.host || "").trim();
    if (host) return `tcp:${host}`;
    const vid = String(probeInfo?.vid || "").toLowerCase();
    const pid = String(probeInfo?.pid || "").toLowerCase();
    if (vid === "1d50" && pid === "6199") return "usb";
    return "";
}

module.exports = {
    MAX_XRDAP_ITEMS,
    DEFAULT_UNLIMITED_PERIOD_US,
    compileXrDapPlan,
    isXrDapProbeCandidate,
    buildXrDapSpecFromProbe
};
