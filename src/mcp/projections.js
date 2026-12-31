"use strict";
const { isDeepStrictEqual: equal } = require("node:util");

function sampling(value) {
    const clock = value?.settings?.clock;
    if (!clock?.limits || !equal(clock.limits, value.limits)) return value;
    const { limits: _limits, ...rest } = clock;
    return { ...value, settings: { ...value.settings, clock: rest } };
}

// The common provider is the selected backend. Preserve overrides, reasons
// and actions for unsupported, delegated and unhealthy features.
function backendStatus(status) {
    if (!status?.backend || !status.capabilities) return status;
    const entries = Object.entries(status.capabilities).map(([name, info]) => {
        if (info?.backend !== status.backend || info.providerId !== status.backend) return [name, info];
        const { backend: _backend, providerId: _providerId, reason, action, ...rest } = info;
        if (reason != null) rest.reason = reason;
        if (action != null) rest.action = action;
        return [name, rest];
    });
    return { ...status, capabilities: Object.fromEntries(entries) };
}

// Keep the exact order and load/runtime role. Only replace entries which
// match a complete section object (including region name).
function memory(value) {
    if (!Array.isArray(value?.regions)) return value;
    const sections = new Map();
    for (const kind of ["flash", "ram"]) {
        for (const [index, section] of (value[kind]?.sections || []).entries())
            sections.set(JSON.stringify(section), kind + ".sections[" + index + "]");
    }
    return {
        ...value,
        regions: value.regions.map((region) => {
            const { sections: items, ...rest } = region;
            if (!items?.length) return region;
            const entries = items.map((s) => sections.get(JSON.stringify(s)) ?? s);
            return entries.some((s) => typeof s === "string") ? { ...rest, sectionRefs: entries } : region;
        })
    };
}

function project(name, value) {
    if (!value || typeof value !== "object") return value;
    switch (name) {
        case "workspace_status": {
            const out = { ...value };
            if (value.config?.backendStatus && equal(value.config.backendStatus, value.capabilities)) {
                const { backendStatus: _status, ...config } = value.config;
                out.config = config;
            }
            if (out.config?.backendStatus)
                out.config = { ...out.config, backendStatus: backendStatus(out.config.backendStatus) };
            if (value.capabilities) out.capabilities = backendStatus(value.capabilities);
            if (value.sampling) out.sampling = sampling(value.sampling);
            return out;
        }
        case "workspace_config": {
            if (!Array.isArray(value.updated) || !value.config) return value;
            const keep = new Set([...value.updated, "warnings", "warning", "errors", "permissionWarning"]);
            return {
                ...value,
                config: Object.fromEntries(Object.entries(value.config).filter(([key]) => keep.has(key)))
            };
        }
        case "sampling_control":
            return sampling(value);
        case "elf_analyze":
            return memory(value);
        case "debug_evaluate":
            if (!Array.isArray(value.results)) return value;
            return {
                ...value,
                results: value.results.map((item) => {
                    const { sessionId, stopEpoch, inspectionEpoch, ...rest } = item;
                    return !item.error &&
                        sessionId === value.sessionId &&
                        stopEpoch === value.stopEpoch &&
                        inspectionEpoch === value.inspectionEpoch
                        ? rest
                        : item;
                })
            };
        default:
            return value;
    }
}

module.exports = { project };
