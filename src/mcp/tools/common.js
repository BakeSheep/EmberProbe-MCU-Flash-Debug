"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { workspaceCsvPath } = require("../../fileIdentity");

const TOOLSETS = Object.freeze(["core", "debug", "cubemx"]);
const MAX_SAMPLE_MS = 25 * 60000;
const INLINE_CSV_MAX = 32 * 1024;

const str = (description = "", extra = {}) => ({
    type: "string",
    ...(description ? { description } : {}),
    ...extra
});
const int = (description = "", minimum = undefined, maximum = undefined, extra = {}) => ({
    type: "integer",
    ...(description ? { description } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...extra
});
const bool = (description = "") => ({ type: "boolean", ...(description ? { description } : {}) });
const panelId = int("", 1);
const strings = (description = "", extra = {}) => ({
    type: "array",
    items: { type: "string", minLength: 1 },
    ...(description ? { description } : {}),
    ...extra
});
const object = (properties = {}, required = []) => ({
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false
});

const confirmation = {
    confirmationId: str(),
    remember: bool()
};

// probeSerial is passed through as a string without case or leading-zero changes.
const flashPlan = {
    elf: str(),
    target: str(),
    probe: str(),
    transport: str("", { enum: ["auto", "swd", "jtag", "hla_swd", "hla_jtag"] }),
    probeSerial: str(),
    adapterSpeedKhz: int("", 0, 2147483647)
};

const variableItem = {
    anyOf: [{ type: "string", minLength: 1 }, object({ name: str(), type: str() }, ["name"])]
};
const variables = { type: "array", items: variableItem, minItems: 1, maxItems: 64 };
const toSpecs = (items) => (items || []).map((item) => (typeof item === "string" ? { name: item } : item));

const cubemx2Operation = object(
    {
        command: str(),
        args: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } }
    },
    ["command"]
);

const cubemx2CandidateHash = str("", { pattern: "^[0-9a-f]{64}$" });

function timestamp(value, name) {
    if (value === undefined) return undefined;
    const parsed = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(parsed))
        throw Object.assign(new Error(`${name} must be epoch milliseconds or an ISO 8601 timestamp`), {
            code: "INVALID_CSV_RANGE"
        });
    return parsed;
}

function sampleTooLong(count, intervalMs) {
    return Object.assign(new Error(`count × intervalMs must not exceed ${MAX_SAMPLE_MS} ms`), {
        code: "SAMPLE_DURATION_TOO_LONG",
        category: "input",
        retryable: false,
        details: { count, intervalMs, durationMs: count * intervalMs, maxDurationMs: MAX_SAMPLE_MS },
        suggestedActions: [
            "Lower count or intervalMs so the capture fits in 25 minutes.",
            "For a longer capture: watch_update(add, destination='chart'), sampling_control(start), then chart_export_csv with outputPath."
        ]
    });
}

function candidateHash(file) {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function workspacePath(context, file) {
    return context?.workspace ? path.resolve(context.workspace, file) : path.resolve(file);
}

function csvOutputPath(context, file) {
    return workspaceCsvPath(context?.workspace || process.cwd(), file);
}

module.exports = {
    TOOLSETS,
    MAX_SAMPLE_MS,
    INLINE_CSV_MAX,
    str,
    int,
    bool,
    panelId,
    strings,
    object,
    confirmation,
    flashPlan,
    variableItem,
    variables,
    toSpecs,
    cubemx2Operation,
    cubemx2CandidateHash,
    timestamp,
    sampleTooLong,
    candidateHash,
    workspacePath,
    csvOutputPath
};
