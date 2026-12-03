"use strict";

const net = require("net");

const HARDWARE_FEATURES = Object.freeze([
    "sampling",
    "variables",
    "variableWrite",
    "runtimeVariables",
    "peripherals",
    "rtt",
    "flash",
    "flashVerify",
    "debug",
    "attachDebug",
    "multicoreDebug",
    "rtos",
    "dataBreakpoints",
    "chipInfo",
    "targetControl",
    "faultRead",
    "targetScan",
    "autoDetect"
]);

const ACTIVATION_MODES = Object.freeze(["workspace-selected", "auto-overlay", "explicit-external"]);
const TRANSPORT_KINDS = Object.freeze(["usb", "tcp", "serial", "dap", "virtual", "custom"]);
const DISCOVERY_SOURCES = Object.freeze(["usb", "manual", "mdns", "script", "scan", "serial", "external"]);
const DEBUG_MODES = Object.freeze(["gdb-server", "external-gdb", "native-dap"]);
const RTT_TRANSPORTS = Object.freeze(["tcp", "ipc", "native-stream", "none"]);
const FACET_NAMES = Object.freeze(["discovery", "sampling", "flash", "debug", "rtt", "chipInfo", "fault", "driver"]);
const CAPABILITY_STATES = Object.freeze(["available", "blocked", "unsupported"]);
const TELEMETRY_SEVERITIES = Object.freeze(["info", "warning", "error"]);

const BACKEND_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_TELEMETRY_METRICS = 16;
const MAX_ENDPOINT_LENGTH = 300;
const CONTROL_CHAR_PATTERN = /[\s\x00-\x1f\x7f]/;

const DEFAULT_SAMPLING_LIMITS = Object.freeze({
    minFrequencyHz: 0.1,
    maxFrequencyHz: 200,
    minIntervalMs: 5,
    maxIntervalMs: 10000,
    minClockKhz: 1000,
    maxClockKhz: 20000,
    clockStepKhz: 1000,
    supportsAdaptiveClock: true,
    supportsUnlimited: true
});

const DEFAULT_SESSION_CAPABILITIES = Object.freeze({
    read: true,
    runtimeRead: true,
    write: true,
    guardedWrite: false,
    nonHaltingWordWrite: true,
    peripherals: true,
    rtt: true,
    rttTransport: "tcp",
    rttBatch: false,
    chipInfo: false,
    batchedFrames: false,
    drainOnStop: false,
    clearBacklogOnDegraded: false
});

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [extra]
 */
function backendError(code, message, extra = {}) {
    return Object.assign(new Error(message), { code, retryable: false, ...extra });
}

function isValidHost(host) {
    if (typeof host !== "string" || !host || host.length > 253) return false;
    if (net.isIP(host) === 4 || net.isIP(host) === 6) return true;
    return host
        .split(".")
        .every((label) => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}

function parseTcpTarget(value) {
    const raw = String(value || "")
        .replace(/^tcp:\/\//i, "")
        .replace(/^tcp:/i, "");
    if (!raw || raw.length > MAX_ENDPOINT_LENGTH || CONTROL_CHAR_PATTERN.test(raw))
        throw backendError("ENDPOINT_INVALID", "TCP endpoint must be host:port or [IPv6]:port without whitespace");
    const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(raw);
    const host = match?.[1] || match?.[2] || "";
    const port = Number(match?.[3]);
    const validHost = match?.[1] ? net.isIP(host) === 6 : isValidHost(host);
    if (!validHost || !Number.isInteger(port) || port < 1 || port > 65535)
        throw backendError("ENDPOINT_INVALID", "TCP endpoint requires a valid IPv4/IPv6/hostname and port 1..65535");
    return {
        host,
        port,
        formatted: `${match[1] ? `[${host}]` : host}:${port}`,
        mdns: /\.local$/i.test(host)
    };
}

function defaultLinkProfile(transportKind, overrides = {}) {
    const highLatency =
        typeof overrides.highLatency === "boolean"
            ? overrides.highLatency
            : transportKind === "tcp" || transportKind === "serial";
    const defaultRpcTimeoutMs =
        Number.isInteger(overrides.defaultRpcTimeoutMs) && overrides.defaultRpcTimeoutMs > 0
            ? overrides.defaultRpcTimeoutMs
            : highLatency
              ? 5000
              : 2000;
    const allowAutoClockBoost =
        typeof overrides.allowAutoClockBoost === "boolean" ? overrides.allowAutoClockBoost : !highLatency;
    return Object.freeze({ highLatency, defaultRpcTimeoutMs, allowAutoClockBoost });
}

/**
 * Normalizes a physical, wireless/TCP, serial, DAP, or virtual endpoint into a canonical frozen descriptor.
 * @param {Record<string, any>} input
 */
function normalizeEndpoint(input) {
    if (!input || typeof input !== "object" || Array.isArray(input))
        throw backendError("ENDPOINT_INVALID", "Endpoint descriptor must be an object");
    const transportKind = String(input.transportKind || input.kind || "").trim();
    if (!TRANSPORT_KINDS.includes(transportKind))
        throw backendError("ENDPOINT_INVALID", `Unsupported transportKind: ${transportKind}`);

    const discoverySource = input.discoverySource
        ? String(input.discoverySource)
        : transportKind === "usb"
          ? "usb"
          : "manual";
    if (!DISCOVERY_SOURCES.includes(discoverySource))
        throw backendError("ENDPOINT_INVALID", `Unsupported discoverySource: ${discoverySource}`);

    /** @type {Record<string, any>} */
    const normalized = {
        transportKind,
        discoverySource,
        anonymous: input.anonymous === true,
        linkProfile: defaultLinkProfile(transportKind, input.linkProfile || {})
    };

    if (transportKind === "tcp") {
        const targetText =
            input.host !== undefined && input.port !== undefined
                ? `${net.isIP(String(input.host)) === 6 ? `[${input.host}]` : input.host}:${input.port}`
                : input.endpoint;
        const parsed = parseTcpTarget(targetText);
        normalized.host = parsed.host;
        normalized.port = parsed.port;
        normalized.endpoint = `tcp:${parsed.formatted}`;
        normalized.mdns = typeof input.mdns === "boolean" ? input.mdns : parsed.mdns;
        normalized.tls = input.tls === true;
        normalized.anonymous =
            input.anonymous !== undefined ? input.anonymous === true : !input.serial && !input.deviceId;
    } else if (transportKind === "serial") {
        const raw = String(input.endpoint || input.path || "")
            .replace(/^serial:/i, "")
            .trim();
        if (!raw || raw.length > MAX_ENDPOINT_LENGTH || /[\x00-\x1f\x7f]/.test(raw))
            throw backendError("ENDPOINT_INVALID", "Serial endpoint requires a valid device path");
        if (input.baudRate !== undefined) {
            const baud = Number(input.baudRate);
            if (!Number.isInteger(baud) || baud <= 0)
                throw backendError("ENDPOINT_INVALID", "Serial baudRate must be a positive integer");
            normalized.baudRate = baud;
        }
        normalized.path = raw;
        normalized.endpoint = `serial:${raw}`;
        // A serial port path alone can be reassigned to another physical device unless bound to a verified serial.
        normalized.anonymous = input.anonymous !== undefined ? input.anonymous === true : !input.serial;
    } else {
        const raw = String(input.endpoint || "").trim();
        if (raw.length > MAX_ENDPOINT_LENGTH || /[\x00-\x1f\x7f]/.test(raw))
            throw backendError("ENDPOINT_INVALID", "Endpoint identifier is invalid");
        normalized.endpoint = raw || `${transportKind}:${input.serial || input.deviceId || "default"}`;
    }

    for (const key of ["serial", "deviceId", "attachmentId", "label", "family"]) {
        if (input[key] !== undefined && input[key] !== null && String(input[key]) !== "") {
            normalized[key] = String(input[key]);
        }
    }
    return Object.freeze(normalized);
}

/**
 * Normalizes a connection identity object shared across authorization, firmware records, and staleness checks.
 * @param {Record<string, any>} identity
 */
function normalizeConnectionIdentity(identity) {
    if (!identity || typeof identity !== "object" || Array.isArray(identity))
        throw backendError("BACKEND_INVALID", "Connection identity must be an object");
    const backendId = String(identity.backendId || identity.backend || "openocd").trim();
    if (!BACKEND_ID_PATTERN.test(backendId))
        throw backendError("BACKEND_INVALID", `Invalid backendId in connection identity: ${backendId}`);
    const transportKind = String(identity.transportKind || identity.kind || "usb").trim();
    if (!TRANSPORT_KINDS.includes(transportKind))
        throw backendError("BACKEND_INVALID", `Invalid transportKind in connection identity: ${transportKind}`);
    const probeSerial = identity.probeSerial || identity.serial;
    const anonymous =
        identity.anonymous === true ||
        identity.selectionIdentity?.anonymous === true ||
        (["tcp", "serial", "usb"].includes(transportKind) && !probeSerial && !identity.deviceId);
    return Object.freeze({
        backendId,
        transportKind,
        ...(identity.endpoint ? { endpoint: String(identity.endpoint) } : {}),
        ...(identity.probe ? { probe: String(identity.probe) } : {}),
        ...(probeSerial ? { probeSerial: String(probeSerial) } : {}),
        ...(identity.deviceId ? { deviceId: String(identity.deviceId) } : {}),
        ...(identity.attachmentId ? { attachmentId: String(identity.attachmentId) } : {}),
        ...(identity.target ? { target: String(identity.target) } : {}),
        ...(identity.sessionId ? { sessionId: String(identity.sessionId) } : {}),
        ...(identity.workspace ? { workspace: String(identity.workspace) } : {}),
        anonymous,
        ...(identity.settingsFingerprint !== undefined
            ? { settingsFingerprint: structuredClone(identity.settingsFingerprint) }
            : {})
    });
}

function hasConnectionTarget(identity) {
    return !!(
        identity.target &&
        (identity.endpoint || identity.probeSerial || identity.deviceId || identity.attachmentId || identity.sessionId)
    );
}

function backendConnectionIdentity(backend, options, { required = true } = {}) {
    const raw = backend.connectionIdentity ? backend.connectionIdentity(options) : options;
    const identity = normalizeConnectionIdentity({ ...raw, backendId: backend.id });
    if (!hasConnectionTarget(identity) || (raw?.backendId && raw.backendId !== backend.id)) {
        if (!required) return null;
        throw backendError(
            "PROBE_IDENTITY_UNVERIFIED",
            `Backend ${backend.id} did not identify its connection and target`
        );
    }
    return identity;
}

/**
 * @param {Record<string, any>} [overrides]
 */
function normalizeSamplingLimits(overrides = {}) {
    const input = overrides && typeof overrides === "object" ? overrides : {};
    const merged = { ...DEFAULT_SAMPLING_LIMITS, ...input };
    const positive = (value, fallback) =>
        Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
    const minFrequencyHz = positive(merged.minFrequencyHz, DEFAULT_SAMPLING_LIMITS.minFrequencyHz);
    const maxFrequencyHz = Math.max(
        minFrequencyHz,
        positive(merged.maxFrequencyHz, DEFAULT_SAMPLING_LIMITS.maxFrequencyHz)
    );
    const derivedMinIntervalMs = Math.min(DEFAULT_SAMPLING_LIMITS.minIntervalMs, 1000 / maxFrequencyHz);
    const minIntervalMs =
        input.minIntervalMs !== undefined ? positive(input.minIntervalMs, derivedMinIntervalMs) : derivedMinIntervalMs;
    const maxIntervalMs = Math.max(
        minIntervalMs,
        positive(merged.maxIntervalMs, DEFAULT_SAMPLING_LIMITS.maxIntervalMs)
    );
    const minClockKhz = positive(merged.minClockKhz, DEFAULT_SAMPLING_LIMITS.minClockKhz);
    const maxClockKhz = Math.max(minClockKhz, positive(merged.maxClockKhz, DEFAULT_SAMPLING_LIMITS.maxClockKhz));
    const clockStepKhz = positive(merged.clockStepKhz, DEFAULT_SAMPLING_LIMITS.clockStepKhz);
    return Object.freeze({
        minFrequencyHz,
        maxFrequencyHz,
        minIntervalMs,
        maxIntervalMs,
        minClockKhz,
        maxClockKhz,
        clockStepKhz,
        supportsAdaptiveClock: input.supportsAdaptiveClock !== false,
        supportsUnlimited: input.supportsUnlimited !== false
    });
}

/**
 * @param {Record<string, any>} [overrides]
 */
function normalizeSessionCapabilities(overrides = {}) {
    const input = overrides && typeof overrides === "object" ? overrides : {};
    const rttTransport = RTT_TRANSPORTS.includes(input.rttTransport)
        ? input.rttTransport
        : input.rtt === false
          ? "none"
          : DEFAULT_SESSION_CAPABILITIES.rttTransport;
    return Object.freeze({
        read: input.read !== false,
        runtimeRead: input.runtimeRead !== false,
        write: input.write !== false,
        guardedWrite: input.guardedWrite === true,
        nonHaltingWordWrite: input.nonHaltingWordWrite !== false,
        peripherals: input.peripherals !== false,
        rtt: input.rtt !== false && rttTransport !== "none",
        rttTransport,
        rttBatch: input.rttBatch === true,
        chipInfo: input.chipInfo === true,
        batchedFrames: input.batchedFrames === true,
        drainOnStop: input.drainOnStop === true,
        clearBacklogOnDegraded: input.clearBacklogOnDegraded === true
    });
}

/**
 * Normalizes optional backend-specific telemetry metrics for generic UI rendering.
 * @param {any[]} [metrics]
 */
function normalizeTelemetryMetrics(metrics = []) {
    if (!Array.isArray(metrics) || !metrics.length) return [];
    const result = [];
    for (const item of metrics) {
        if (result.length >= MAX_TELEMETRY_METRICS) break;
        if (!item || typeof item !== "object") continue;
        const id = String(item.id || "")
            .trim()
            .slice(0, 64);
        const label = String(item.label || "")
            .trim()
            .slice(0, 64);
        if (!id || !label) continue;
        const value =
            typeof item.value === "number" || typeof item.value === "string" ? String(item.value).slice(0, 128) : "";
        if (!value) continue;
        const severity = TELEMETRY_SEVERITIES.includes(item.severity) ? item.severity : "info";
        result.push(
            Object.freeze({
                id,
                label,
                value,
                ...(item.inline === true ? { inline: true } : {}),
                ...(item.inlineText ? { inlineText: String(item.inlineText).slice(0, 64) } : {}),
                severity
            })
        );
    }
    return result;
}

/**
 * Validates a hardware backend descriptor before registration.
 * @param {Record<string, any>} descriptor
 * @returns {Record<string, any>}
 */
function validateBackendDescriptor(descriptor) {
    if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor))
        throw backendError("BACKEND_INVALID", "Backend descriptor must be an object");
    if (typeof descriptor.id !== "string" || !BACKEND_ID_PATTERN.test(descriptor.id))
        throw backendError("BACKEND_INVALID", `Backend id must match ${BACKEND_ID_PATTERN}: ${descriptor.id}`);
    if (typeof descriptor.displayName !== "string" || !descriptor.displayName.trim())
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} requires a non-empty displayName`);
    if (!ACTIVATION_MODES.includes(descriptor.activationMode))
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} has invalid activationMode`);
    if (
        !Array.isArray(descriptor.transportKinds) ||
        !descriptor.transportKinds.length ||
        descriptor.transportKinds.some((kind) => !TRANSPORT_KINDS.includes(kind))
    )
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} requires valid transportKinds`);
    if (descriptor.priority !== undefined && !Number.isFinite(descriptor.priority))
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} priority must be a finite number`);
    if (descriptor.settingKeys !== undefined) {
        if (
            !Array.isArray(descriptor.settingKeys) ||
            descriptor.settingKeys.some((key) => typeof key !== "string" || !key)
        )
            throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} settingKeys must be non-empty strings`);
    }
    const exclusivity = descriptor.exclusivity || {};
    if (typeof exclusivity !== "object" || Array.isArray(exclusivity))
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} exclusivity must be an object`);
    if (
        exclusivity.incompatibleWithActive !== undefined &&
        (!Array.isArray(exclusivity.incompatibleWithActive) ||
            exclusivity.incompatibleWithActive.some((name) => typeof name !== "string" || !name))
    )
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} incompatibleWithActive must be strings`);
    const facets = descriptor.facets || {};
    if (typeof facets !== "object" || Array.isArray(facets))
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} facets must be an object`);
    for (const [name, facet] of Object.entries(facets)) {
        if (!FACET_NAMES.includes(name))
            throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} declares unknown facet: ${name}`);
        if (facet !== null && (typeof facet !== "object" || Array.isArray(facet)))
            throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} facet ${name} must be an object`);
    }
    if (facets.debug?.mode && !DEBUG_MODES.includes(facets.debug.mode))
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} has invalid debug mode: ${facets.debug.mode}`);
    if (descriptor.resolveCapabilities !== undefined && typeof descriptor.resolveCapabilities !== "function")
        throw backendError("BACKEND_INVALID", `Backend ${descriptor.id} resolveCapabilities must be a function`);
    return Object.freeze({
        ...descriptor,
        priority: Number.isFinite(descriptor.priority) ? Number(descriptor.priority) : 0,
        settingKeys: Object.freeze([...new Set(descriptor.settingKeys || [])]),
        transportKinds: Object.freeze([...new Set(descriptor.transportKinds)]),
        exclusivity: Object.freeze({
            holdsPhysicalProbe: exclusivity.holdsPhysicalProbe !== false,
            persistentHold: exclusivity.persistentHold === true,
            incompatibleWithActive: Object.freeze([...(exclusivity.incompatibleWithActive || [])])
        }),
        facets: Object.freeze({ ...facets })
    });
}

module.exports = {
    HARDWARE_FEATURES,
    ACTIVATION_MODES,
    TRANSPORT_KINDS,
    DISCOVERY_SOURCES,
    DEBUG_MODES,
    RTT_TRANSPORTS,
    FACET_NAMES,
    CAPABILITY_STATES,
    TELEMETRY_SEVERITIES,
    BACKEND_ID_PATTERN,
    DEFAULT_SAMPLING_LIMITS,
    DEFAULT_SESSION_CAPABILITIES,
    backendError,
    parseTcpTarget,
    defaultLinkProfile,
    normalizeEndpoint,
    normalizeConnectionIdentity,
    hasConnectionTarget,
    backendConnectionIdentity,
    normalizeSamplingLimits,
    normalizeSessionCapabilities,
    normalizeTelemetryMetrics,
    validateBackendDescriptor
};
