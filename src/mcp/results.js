"use strict";
// Converts Bridge results and errors into MCP tool results with unified error/unknown envelopes
// and control-key preservation when oversized text must be shortened.
const { diagnosticForError } = require("../agent/client");
const { toolForMethod } = require("./tools");

const MAX_TEXT = 60000;

// Control fields that must remain intact when shortening oversized JSON text responses so agents
// never lose error codes, status, pagination cursors, failure indices, or recovery actions.
const PROTECTED_KEYS = new Set([
    "ok",
    "tool",
    "action",
    "stage",
    "status",
    "type",
    "operation",
    "code",
    "category",
    "retryable",
    "resultUnknown",
    "nextCursor",
    "resultCursor",
    "nextStart",
    "failureReasons",
    "failedIndices",
    "succeeded",
    "failed",
    "nextActions",
    "suggestedActions",
    "actions",
    "confirmationRequired",
    "confirmationId",
    "expiresAt",
    "choices",
    "stateVersion",
    "historyRevision",
    "generation",
    "beforeCursor",
    "afterCursor",
    "cursor",
    "panelId",
    "workspaceId",
    "textTruncated"
]);

// Copy of value with non-protected arrays cut to `items` entries and non-protected strings cut to `chars`
// characters; each cut marks what was omitted while preserving control headers and cursors.
function shorten(value, items, chars, key = "") {
    if (PROTECTED_KEYS.has(key)) return value;
    if (typeof value === "string")
        return value.length > chars ? `${value.slice(0, chars)}… [${value.length - chars} more characters]` : value;
    if (Array.isArray(value)) {
        const kept = value.slice(0, items).map((item) => shorten(item, items, chars));
        if (value.length > items) kept.push(`… ${value.length - items} more items`);
        return kept;
    }
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, shorten(item, items, chars, k)]));
}

// Only needed for a split batch. Bound the summary even if every item failed.
function batchFailures(value) {
    const batch = value?.error?.details?.failedIndices ? value.error.details : value;
    if (!Array.isArray(batch?.failedIndices)) return {};
    const reasons = [];
    const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
    for (const [i, index] of batch.failedIndices.slice(0, 64).entries()) {
        const item =
            batch.results?.[index] ??
            batch.registers?.[index] ??
            batch.variableErrors?.[i] ??
            Object.values(batch.errors || {}).find((e) => e.index === index);
        if (!item) continue;
        const error = item.error || item;
        const code = clip(String(error.code || item.code || "ERROR"), 48);
        const message = String(error.message || item.message || (typeof error === "string" ? error : code));
        const reason = { index, code, message: clip(message, 160) };
        if (Buffer.byteLength(JSON.stringify(reason)) > 480) {
            reason.code = clip(code, 32);
            reason.message = clip(message, 32);
        }
        reasons.push(reason);
    }
    return reasons.length ? { failureReasons: reasons } : {};
}

function fallbackSummary(value, note) {
    /** @type {Record<string, any>} */
    const out = { textTruncated: note };
    if (value && typeof value === "object") {
        for (const key of [
            "ok",
            "tool",
            "action",
            "stage",
            "status",
            "nextCursor",
            "resultCursor",
            "nextStart",
            "failureReasons",
            "failedIndices",
            "succeeded",
            "failed",
            "nextActions",
            "stateVersion",
            "historyRevision",
            "confirmationRequired",
            "confirmationId",
            "expiresAt",
            "choices",
            "generation",
            "beforeCursor",
            "afterCursor",
            "panelId",
            "workspaceId"
        ]) {
            if (value[key] !== undefined) out[key] = value[key];
        }
        if (value.error && typeof value.error === "object") {
            out.code = typeof value.error.code === "string" ? value.error.code.slice(0, 128) : undefined;
            out.error = {
                code: out.code,
                category: value.error.category,
                stage: value.error.stage,
                retryable: value.error.retryable,
                message: typeof value.error.message === "string" ? value.error.message.slice(0, 512) : undefined,
                suggestedActions: value.error.suggestedActions
            };
        }
        out.resultUnknown = value?.status === "unknown" || value?.error?.details?.resultUnknown === true;
    }
    return JSON.stringify(out);
}

// Most clients hand the model only this text, so an oversized result is shortened into valid JSON (arrays
// and strings tightened step by step) while preserving control keys. structuredContent keeps the full result.
function text(value) {
    const json = JSON.stringify(value);
    if (json.length <= MAX_TEXT) return json;
    if (!value.failureReasons) value = { ...value, ...batchFailures(value) };
    const note = `Shortened from ${json.length} characters: entries marked … were left out. structuredContent holds the full result; narrow the request to see the rest here.`;
    for (let items = 256, chars = 4096; items >= 1; items >>= 1, chars = Math.max(64, chars >> 1)) {
        const shortened = JSON.stringify({ textTruncated: note, ...shorten(value, items, chars) });
        if (shortened.length <= MAX_TEXT) return shortened;
    }
    return fallbackSummary(value, note);
}

// structuredContent must be an object; array or scalar results are wrapped in result.
function structured(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : { result: value };
}

function success(value) {
    const content = structured(value);
    return { content: [{ type: "text", text: text(content) }], structuredContent: content };
}

/**
 * @param {any} error
 * @param {string | { tool?: string, action?: string, method?: string, stage?: string }} [context]
 */
function failure(error, context = "") {
    const meta =
        typeof context === "string"
            ? { tool: toolForMethod(context), action: context, stage: undefined }
            : {
                  tool: context?.tool || toolForMethod(context?.action || context?.method || ""),
                  action: context?.action || context?.method || "",
                  stage: context?.stage
              };
    const diagnostic = diagnosticForError(error, {
        operation: meta.action,
        stage: meta.stage,
        methodLabel: toolForMethod
    });
    const resultUnknown = diagnostic.error?.details?.resultUnknown === true;
    const envelope = {
        ok: false,
        tool: meta.tool || "",
        action: meta.action || diagnostic.operation || "",
        stage: diagnostic.error?.stage || meta.stage || "request",
        status: resultUnknown ? "unknown" : "error",
        type: "diagnostic",
        operation: diagnostic.operation,
        error: diagnostic.error,
        nextActions: diagnostic.error?.suggestedActions || []
    };
    const visible = { ...envelope, error: { ...envelope.error, suggestedActions: undefined } };
    return { isError: true, content: [{ type: "text", text: text(visible) }], structuredContent: envelope };
}

// Failures with a domain meaning (such as an unready preflight) are returned as is and marked as errors.
function rejected(value) {
    const content = structured(value);
    return { isError: true, content: [{ type: "text", text: text(content) }], structuredContent: content };
}

module.exports = { batchFailures, success, failure, rejected, structured, text, MAX_TEXT, PROTECTED_KEYS };
