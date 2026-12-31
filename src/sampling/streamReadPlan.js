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

// A runtime graph describes the entire object, even for a plain member of a class
// containing unrelated pointers. Only follow explicit, constant offsets inside the
// validated root. Sidebar reads still need runtime trees for write metadata.
function fixedGraphScalar(watch) {
    const { runtimeLayout: layout, runtimeSegments: path, address, size } = watch;
    if (!Array.isArray(layout?.types) || !Array.isArray(path) || !path.length || path.length > 64) return null;
    if (
        watch.runtimeSeparateRead ||
        watch.runtimeExpanded?.length ||
        watch.isComposite ||
        watch.runtimeLeaf ||
        watch.isReference ||
        watch.runtimeReferencePath ||
        watch.isPointer ||
        watch.derefPath ||
        watch.bitSize != null ||
        address + size > 0x100000000
    )
        return null;
    if (!watch.runtimeRanges?.some((r) => address >= r.start && address + size <= r.end)) return null;
    let node = layout.types[layout.root];
    if (node?.byteSize !== size || size <= 0) return null;
    let offset = 0;
    for (const step of path) {
        if (node.unobservable || node.stl) return null;
        let child;
        let delta;
        if (step?.kind === "member" && (node.kind === "class" || node.kind === "struct")) {
            const fields = node.fields?.filter((field) => field.name === step.name);
            if (fields?.length !== 1) return null;
            const field = fields[0];
            if (
                field.unobservable ||
                field.isBase ||
                field.virtual ||
                field.expression != null ||
                field.memberRole ||
                field.bitSize != null ||
                field.bitOffset != null ||
                field.dataBitOffset != null
            )
                return null;
            child = layout.types[field.type];
            delta = field.offset;
        } else if (step?.kind === "index" && node.kind === "array") {
            if (
                !Number.isSafeInteger(step.index) ||
                step.index < 0 ||
                !Number.isSafeInteger(node.count) ||
                step.index >= node.count
            )
                return null;
            child = layout.types[node.target];
            if (!child || child.byteSize * node.count !== node.byteSize) return null;
            delta = step.index * child.byteSize;
        } else return null;
        if (
            !Number.isSafeInteger(delta) ||
            delta < 0 ||
            !Number.isSafeInteger(child?.byteSize) ||
            child.byteSize <= 0 ||
            delta + child.byteSize > node.byteSize
        )
            return null;
        offset += delta;
        node = child;
    }
    if (
        node.kind !== "scalar" ||
        node.unobservable ||
        node.isBoolean ||
        node.enumInfo ||
        node.watchType !== watch.type ||
        !/^(?:[iu](?:8|16|32|64)|f(?:32|64))$/.test(watch.type) ||
        node.byteSize * 8 !== Number(watch.type.slice(1))
    )
        return null;
    return { address: address + offset, size: node.byteSize };
}

module.exports = {
    DEFAULT_UNLIMITED_PERIOD_US,
    MIN_PERIOD_US,
    MAX_PERIOD_US,
    SIDEBAR_PERIOD_US,
    clampPeriodUs,
    addressInRanges,
    alignedReadChunks,
    fixedGraphScalar,
    mergeOverlappingRanges,
    gcd,
    subscriptionTiming
};
