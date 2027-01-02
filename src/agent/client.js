"use strict";
const http = require("http");
const { locate } = require("./bridgeLocator");
const { DEFAULT_IMAGE_START_AND_STATE_TIMEOUT_MS } = require("../debug/timeouts");
const { DIAGNOSTICS } = require("./diagnostics");
const { READ_ONLY_METHODS, OBSERVATION_METHODS } = require("./methods");
const { classifyTargetMismatch } = require("../chip/targetIdentity");

// These calls may perform a one-time USB driver installation before reading hardware.
const DRIVER_SETUP_METHODS = new Set([
    "chip.read",
    "target.control",
    "fault.read",
    "peripherals.read",
    "variables.read",
    "variables.sample",
    "variables.write",
    "sampling.start",
    "rtt.start",
    "debug.start",
    "flash.execute",
    "flash.program",
    "flash.verify"
]);

// Status queries that confirm the real outcome after a state-changing call times out.
const STATUS_QUERY_FOR = {
    "workspace.config": "workspace.status",
    "workspace.sync": "workspace.status",
    "rtt.start": "workspace.status",
    "rtt.stop": "workspace.status",
    "rtt.configure": "workspace.status",
    "rtt.record": "workspace.status",
    "rtt.write": "rtt.read",
    "chip.read": "probe.list",
    "fault.read": "probe.list",
    "peripherals.read": "probe.list",
    "variables.read": "probe.list",
    "variables.sample": "probe.list",
    "variables.exportCsv": "workspace.status",
    "cubemx.execute": "cubemx.status",
    "cubemx.start": "cubemx.status",
    "cubemx.prepare": "cubemx.status",
    "cubemx.check": "cubemx.status",
    "cubemx.cancel": "cubemx.status",
    "probe.select": "probe.list",
    "probe.scan.targets": "probe.list",
    "svd.download": "svd.list",
    "debug.start": "workspace.status",
    "debug.control": "workspace.status",
    "target.control": "chip.read",
    "watch.add": "workspace.status",
    "watch.remove": "workspace.status",
    "chart.history.clear": "workspace.status",
    "sampling.start": "workspace.status",
    "sampling.stop": "workspace.status",
    "sampling.configure": "workspace.status",
    "debug.breakpoints.update": "debug.breakpoints.list",
    "peripherals.write": "peripherals.read",
    "variables.write": "variables.read",
    "flash.authorize": "workspace.status",
    "flash.execute": "workspace.status",
    "flash.verify": "workspace.status"
};

function isReadOnlyMethod(method) {
    return READ_ONLY_METHODS.has(method);
}

// RTOS snapshots and paused-object inspection are only provided by the native emberprobe debugger.
function requiresNativeSession(operation) {
    return (
        typeof operation === "string" &&
        (operation.startsWith("rtos.") || ["debug.inspect", "debug.snapshot"].includes(operation))
    );
}

// Lightweight prefix/suffix category inference so throw sites don't need a 500-entry static table.
function inferCategory(code) {
    if (!code || typeof code !== "string") return "error";
    if (
        code === "BAD_REQUEST" ||
        code === "INVALID_PARAMS" ||
        code === "INVALID_ARGUMENT" ||
        code.startsWith("INVALID_")
    )
        return "input";
    if (
        code === "UNAUTHORIZED" ||
        code === "FORBIDDEN_HOST" ||
        code.includes("PERMISSION") ||
        code.includes("FORBIDDEN")
    )
        return "permission";
    if (code.endsWith("_CANCELLED") || code.endsWith(".cancelled")) return "cancelled";
    if (code.endsWith("_TIMEOUT")) return "timeout";
    if (code.endsWith("_BUSY") || code.endsWith("_CONFLICT") || code.endsWith("_LIMIT_EXCEEDED"))
        return "resource_conflict";
    if (code.includes("CONFIRMATION")) return "user_decision";
    if (code.startsWith("BACKEND_") || code.endsWith("_UNSUPPORTED")) return "backend";
    if (code.startsWith("PROBE_DRIVER_")) return "probe_driver";
    if (code.startsWith("PROBE_") || code.startsWith("TARGET_") || code.startsWith("CHIP_")) return "target_connection";
    if (code.startsWith("DEBUG_") || code.startsWith("RTOS_")) return "debug_state";
    if (code.startsWith("RTT_")) return "rtt";
    if (code.startsWith("SVD_") || code.startsWith("PERIPHERAL_")) return "peripherals";
    if (code.startsWith("ELF_") || code.startsWith("DWARF_") || code.startsWith("HEX_") || code.startsWith("FLASH_"))
        return "firmware";
    if (code.startsWith("CUBEMX")) return "cubemx";
    if (code.startsWith("CONFIG_") || code.startsWith("NO_WORKSPACE") || code.startsWith("PATH_OUTSIDE_"))
        return "configuration";
    if (code.startsWith("deployment.") || code.startsWith("flash.")) return "configuration";
    if (code.startsWith("HISTORY_") || code.startsWith("CSV_") || code.startsWith("SAMPLING_")) return "history";
    if (code.startsWith("VARIABLE") || code.startsWith("LIVE_") || code.startsWith("WRITE_")) return "variables";
    if (code.startsWith("BRIDGE_")) return "connection";
    return "error";
}

/**
 * Normalizes any Bridge/service/transport error into a compact, fact-based diagnostic object.
 * @param {any} error
 * @param {{ operation?: string, stage?: string, methodLabel?: (method: string) => string }} [context]
 */
function diagnosticForError(error, context = {}) {
    let code = error?.code || "UNKNOWN_ERROR";
    if (code === "ECONNREFUSED" || code === "ECONNRESET") code = "BRIDGE_UNAVAILABLE";
    const preset = DIAGNOSTICS[code];
    const details = error?.details && typeof error.details === "object" ? { ...error.details } : {};
    let category = error?.category || preset?.[0] || inferCategory(code);
    let hint = typeof error?.hint === "string" && error.hint ? error.hint : preset?.[1] || "";
    let retryable = error?.retryable ?? preset?.[2] ?? false;

    if (
        code === "FLASH_CONFIRMATION_REQUIRED" &&
        (context.operation === "flash.execute" || context.operation === "flash.verify")
    ) {
        if (!error?.category) category = "user_decision";
        if (!error?.hint) hint = "Re-run flash_program or flash_verify to obtain a fresh confirmation plan.";
    }

    if (code === "PROBE_TARGET_MISMATCH") {
        const mismatchKind =
            details.mismatchKind ||
            (details.observed !== undefined || details.expected !== undefined
                ? classifyTargetMismatch(details.expected, details.observed, details.field).kind
                : "different_chip");
        details.mismatchKind = mismatchKind;
        if (mismatchKind === "suspected_sleep_or_bus_fault") {
            if (!error?.category) category = "target_connection";
            if (error?.retryable === undefined) retryable = true;
            if (!error?.hint)
                hint =
                    "Observed all-zero IDCODE/UID (possible sleep/WFI, unpowered target, or SWD fault). Check power/reset and retry chip_read; do not rebind on all-zero readings.";
        } else if (!error?.hint) {
            hint =
                "Different chip detected; check probe_list(scanTargets: true) or call probe_select(rebindTarget: true) if the board change is intentional.";
        }
    }

    if (requiresNativeSession(context.operation || details.method)) {
        if (code === "DEBUG_SESSION_NOT_ACTIVE" && !error?.hint)
            hint = "Requires a native emberprobe debug session; start or attach with debug_control.";
        else if (code === "DEBUG_SESSION_CONFLICT" && !error?.hint)
            hint = "Select one native emberprobe session via workspace_config(debugSession) or stop extra sessions.";
        else if (code === "TARGET_NOT_PAUSED" && !error?.hint)
            hint = "Pause the native emberprobe session with debug_control(action: 'pause') first.";
    }

    if (code === "BRIDGE_TIMEOUT") {
        const method = details.method || context.operation || "";
        const readOnly = isReadOnlyMethod(method);
        details.resultUnknown = !readOnly;
        if (error?.retryable === undefined) retryable = readOnly;
        if (!error?.hint) {
            const label = context.methodLabel || ((m) => m);
            const statusTarget = STATUS_QUERY_FOR[method] ? label(STATUS_QUERY_FOR[method]) : "workspace_status";
            hint = readOnly
                ? "Read-only request timed out; safe to retry once if preconditions are unchanged."
                : `State-changing request timed out with unknown outcome; verify via ${statusTarget} before retrying.`;
        }
    }

    const normalized = {
        code,
        category,
        stage: error?.stage || details.stage || context.stage || "request",
        retryable: Boolean(retryable),
        message: error?.message || String(error),
        ...(hint ? { hint } : {}),
        ...(Object.keys(details).length ? { details } : {})
    };
    return {
        ok: false,
        operation: context.operation || "",
        error: normalized
    };
}

// Client labels are URI-encoded for the Bridge audit log. Authentication uses the separate bearer token.
function channelHeaders(channel) {
    const headers = { "X-EmberProbe-Channel": "mcp" };
    if (channel.client) headers["X-EmberProbe-Client"] = encodeURIComponent(channel.client);
    return headers;
}

function send(located, channel, method, params, budget, signal) {
    const info = located.descriptor;
    const body = Buffer.from(JSON.stringify({ method, params: params || {} }));
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
        const request = http.request(
            {
                host: info.host,
                port: info.port,
                path: "/v1/call",
                method: "POST",
                headers: {
                    Authorization: `Bearer ${info.token}`,
                    "Content-Type": "application/json",
                    "Content-Length": body.length,
                    ...channelHeaders(channel)
                },
                timeout: budget,
                signal
            },
            (response) => {
                const chunks = [];
                response.on("data", (chunk) => chunks.push(chunk));
                response.on("end", () => {
                    try {
                        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                        if (!payload.ok) {
                            const error = new Error(payload.error?.message || "Agent Bridge request failed");
                            Object.assign(error, payload.error || {});
                            reject(error);
                        } else resolve(payload.result);
                    } catch (error) {
                        reject(error);
                    }
                });
            }
        );
        request.on("timeout", () =>
            request.destroy(
                Object.assign(new Error("Agent Bridge request timed out"), {
                    code: "BRIDGE_TIMEOUT",
                    details: { method, timeoutMs: budget, elapsedMs: Date.now() - startedAt }
                })
            )
        );
        request.on("error", (error) => {
            const err = /** @type {NodeJS.ErrnoException & { details?: Record<string, unknown> }} */ (error);
            if (err && typeof err === "object" && !err.details)
                err.details = { method, transportError: err.code || "transport" };
            reject(err);
        });
        request.end(body);
    });
}

// Timeout errors report the effective (clamped) timeout budget and start time so agents can judge elapsed time.
function requestBudget(method, timeoutMs) {
    let defaultMs = DRIVER_SETUP_METHODS.has(method) ? 360000 : 20000;
    if (method === "workspace.config") defaultMs = 120000;
    if (method === "debug.start") defaultMs += DEFAULT_IMAGE_START_AND_STATE_TIMEOUT_MS;
    return Math.max(1000, Math.min(2147483647, Number(timeoutMs) || defaultMs));
}

// A refused registry connection never reached the Bridge. Retry discovery when its window is closing.
async function callVia(channel, workspace, method, params, timeoutMs, signal) {
    const budget = requestBudget(method, timeoutMs);
    const exclude = new Set();
    let refused;
    for (;;) {
        let located;
        try {
            located =
                channel.located ||
                locate(workspace, { exclude, instance: channel.instance, registryDir: channel.registryDir });
        } catch (error) {
            if (refused && error.code === "BRIDGE_UNAVAILABLE" && !error.details?.bridgeDisabledFor) throw refused;
            throw error;
        }
        try {
            const result = await send(located, channel, method, params, budget, signal);
            if (located.secondaryRoot && result && typeof result === "object" && !Array.isArray(result))
                return { ...result, bridge: { workspace: located.primaryWorkspace, notice: "BRIDGE_SECONDARY_ROOT" } };
            return result;
        } catch (error) {
            if (
                error?.code === "ECONNREFUSED" &&
                !channel.located &&
                located.source === "registry" &&
                !exclude.has(located.instanceId)
            ) {
                exclude.add(located.instanceId);
                refused = error;
                continue;
            }
            if (error?.code === "BRIDGE_TIMEOUT" && DRIVER_SETUP_METHODS.has(method)) {
                try {
                    const inventory = await callVia(channel, workspace, "probe.list", {}, 20000);
                    error.details = { ...error.details, driverInventory: inventory };
                } catch (queryError) {
                    error.details = {
                        ...error.details,
                        driverStatusQueryError: String(queryError?.code || queryError?.message || queryError)
                    };
                }
            }
            throw error;
        }
    }
}

function call(workspace, method, params, timeoutMs) {
    return callVia({}, workspace, method, params, timeoutMs);
}

module.exports = {
    call,
    callVia,
    diagnosticForError,
    inferCategory,
    isReadOnlyMethod,
    READ_ONLY_METHODS,
    OBSERVATION_METHODS,
    DRIVER_SETUP_METHODS,
    STATUS_QUERY_FOR,
    DIAGNOSTICS
};
