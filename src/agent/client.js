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

// Queries that confirm the real outcome after a state-changing call times out; unlisted methods get a generic hint.
const STATUS_QUERY_FOR = {
    "workspace.config": "workspace.status",
    "project.build": "build.status",
    "rtt.start": "rtt.status",
    "rtt.stop": "rtt.status",
    "rtt.configure": "rtt.status",
    "rtt.record": "rtt.status",
    "rtt.write": "rtt.read",
    "chip.read": "probe.list",
    "fault.read": "probe.list",
    "peripherals.read": "probe.list",
    "variables.read": "probe.list",
    "variables.sample": "probe.list",
    "variables.exportCsv": "chart.history.status",
    "cubemx.execute": "cubemx.status",
    "cubemx.start": "cubemx.status",
    "cubemx.prepare": "cubemx.status",
    "cubemx.check": "cubemx.status",
    "cubemx.cancel": "cubemx.status",
    "cubemx.init": "workspace.status",
    "config.set": "config.get",
    "probe.select": "probe.list",
    "probe.scan.targets": "probe.list",
    "svd.bind": "svd.list",
    "svd.download": "svd.list",
    "memory.source.set": "memory.source.get",
    "debug.start": "debug.status",
    "debug.select": "debug.status",
    "debug.control": "debug.status",
    "target.control": "chip.read",
    "watch.add": "watch.list",
    "watch.remove": "watch.list",
    "chart.history.clear": "chart.history.status",
    "sampling.start": "sampling.status",
    "sampling.stop": "sampling.status",
    "sampling.configure": "sampling.status",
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

// Diagnostic placeholders render tool and parameter names and attach the corresponding Bridge actions.
const RENDERINGS = {
    config: {
        label: 'workspace_status（sections: ["config"]）与 workspace_config',
        methods: ["workspace.status", "workspace.config"]
    },
    configSvd: { label: "workspace_config（svd/svdHash）", methods: ["workspace.config"] },
    list: { label: "variables_list（query）", methods: ["variables.list"] },
    chipRead: { label: "chip_read", methods: ["chip.read"] },
    peripheralRead: { label: "peripherals_read", methods: ["peripherals.read"] },
    peripheralList: { label: "peripherals_list（query）", methods: ["peripherals.list"] },
    debugStart: { label: "debug_control（action: start/attach）", methods: ["debug.start"] },
    debugPause: { label: "debug_control（action: pause）", methods: ["debug.control"] },
    debugStatus: { label: 'workspace_status（sections: ["debug"]）', methods: ["debug.status"] },
    pause: { label: "debug_control（action: pause）", methods: ["debug.control"] },
    restart: { label: "debug_control（action: restart）", methods: ["debug.control"] },
    stop: { label: "debug_control（action: stop）", methods: ["debug.control"] },
    start: { label: "debug_control（action: start）", methods: ["debug.start"] },
    thread: { label: "threadId", methods: [] },
    source: { label: "file 参数", methods: [] },
    breakpoints: { label: "debug_inspect（action: breakpoints）", methods: ["debug.breakpoints.list"] },
    last: { label: "lastSeconds", methods: [] },
    panel: { label: "panelId", methods: [] },
    csvVariables: { label: "variables", methods: [] }
};

function renderSuggestions(texts, methodLabel = (method) => method) {
    const methods = new Set();
    const suggestedActions = texts.map((text) =>
        String(text).replace(/\{\{([a-zA-Z]+)(?::([^}]*))?\}\}/g, (match, key, value) => {
            if (key === "method") {
                if (value) methods.add(value);
                if (value) return methodLabel(value);
                return "对应的状态查询工具";
            }
            const rendering = RENDERINGS[key];
            if (!rendering) return match;
            for (const method of rendering.methods) methods.add(method);
            return rendering.label;
        })
    );
    return { suggestedActions, actions: Array.from(methods, (method) => ({ method })) };
}

function diagnosticForError(error, context = {}) {
    let code = error?.code || "UNKNOWN_ERROR";
    if (code === "ECONNREFUSED" || code === "ECONNRESET") code = "BRIDGE_UNAVAILABLE";
    const preset = DIAGNOSTICS[code] || [];
    const details = { ...(error?.details || {}) };
    let category = error?.category || preset[0] || "unknown";
    let likelyCause = error?.likelyCause || preset[1] || "当前错误未能自动归类，请结合 message 与 details 继续判断。";
    let retryable = error?.retryable ?? preset[3] ?? false;
    let suggestedActions = error?.suggestedActions || preset[2] || ["保留本诊断并检查 EmberProbe 与当前硬件后端日志。"];

    if (
        code === "FLASH_CONFIRMATION_REQUIRED" &&
        (context.operation === "flash.execute" || context.operation === "flash.verify")
    ) {
        if (!error?.category) category = "user_decision";
        if (!error?.likelyCause)
            likelyCause = "烧录或校验需要新的显式确认（缺少 confirmationId，或连接的芯片/链路速率已变化）。";
        if (!error?.suggestedActions)
            suggestedActions = [
                "重新调用 flash_program 或 flash_verify 获取新的确认计划，向用户确认后再提交返回的 confirmationId。"
            ];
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
            if (!error?.likelyCause)
                likelyCause =
                    "观测到的芯片身份寄存器为全 0 或缺失，目标可能处于低功耗/WFI、未启用 DBGMCU 时钟、未供电或 SWD 连接异常，并非一定是更换了开发板。";
            if (!error?.suggestedActions)
                suggestedActions = [
                    "先检查目标供电、复位状态与 SWD 接线（或确认固件未在低功耗休眠中关闭调试端口），再调用 {{chipRead}} 重新确认芯片身份。",
                    "若确认已更换为目标开发板且芯片身份非全 0，再调用 probe_select（rebindTarget: true）显式重新核验并绑定，不要对全 0 读数强行重绑。"
                ];
        } else {
            if (!error?.likelyCause)
                likelyCause =
                    "检测到与自动模式已记录目标不同的有效芯片（非零 UID/IDCODE 不一致），已中止操作以防误刷或误写。";
            if (!error?.suggestedActions)
                suggestedActions = [
                    "先核对物理连接的开发板是否为预期目标；如接错探针，调用 probe_list（scanTargets: true）查看各探针对应的芯片并用 probe_select 切换。",
                    "若确认已换板并要切换到当前芯片，调用 probe_select（rebindTarget: true）重新读取并确认绑定当前目标后重试。"
                ];
        }
    }

    // RTOS snapshots and paused-object inspection need a native emberprobe session; suggested actions must say how to
    // start one.
    if (requiresNativeSession(context.operation || details.method)) {
        if (code === "DEBUG_SESSION_NOT_ACTIVE" && !error?.suggestedActions)
            suggestedActions = [
                "RTOS 快照与暂停对象检查需要原生 emberprobe 调试会话：使用 {{debugStart}} 启动后重试。"
            ];
        else if (code === "DEBUG_SESSION_CONFLICT" && !error?.suggestedActions)
            suggestedActions = ["在 IDE 中停止多余的调试会话，保留唯一的原生 emberprobe 会话后重试。"];
        else if (code === "TARGET_NOT_PAUSED" && !error?.suggestedActions)
            suggestedActions = ["使用 {{debugPause}} 暂停原生 emberprobe 会话后重试。"];
    }
    // A transport timeout has no server result: read-only methods may be retried once if preconditions are unchanged;
    // state-changing methods have an unknown result, so query the actual state, never resend automatically, and never
    // claim the request was cancelled.
    if (code === "BRIDGE_TIMEOUT") {
        const method = details.method || context.operation || "";
        const readOnly = isReadOnlyMethod(method);
        details.resultUnknown = !readOnly;
        if (error?.retryable === undefined) retryable = readOnly;
        if (!error?.suggestedActions)
            suggestedActions = readOnly
                ? [
                      "超时只说明未在预算内收到响应，不代表请求失败；先区分事实与假设。",
                      "这是只读查询：前置条件不变时最多重试一次，仍超时则保留诊断并检查 Bridge 与扩展状态。"
                  ]
                : [
                      "超时只说明未在预算内收到响应；这是状态变更请求，成败未知，需核对实际状态后再判断。",
                      `先用 {{method:${STATUS_QUERY_FOR[method] || ""}}} 核对实际状态，再决定下一步；不要自动重发该请求。`,
                      "确认未生效且前置条件允许后，才可重新发起。"
                  ];
    }
    const rendered = renderSuggestions(suggestedActions, context.methodLabel);
    return {
        ok: false,
        type: "diagnostic",
        operation: context.operation || "",
        error: {
            code,
            category,
            stage: error?.stage || details.stage || context.stage || "request",
            message: error?.message || String(error),
            likelyCause,
            retryable,
            suggestedActions: rendered.suggestedActions,
            actions: rendered.actions,
            details
        }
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
                    ...(method === "cubemx.init" ? { "X-EmberProbe-Method": method } : {}),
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
            // Connection failures (ECONNREFUSED, ECONNRESET, ...) keep the original transport error code and method
            // context; diagnosticForError maps them to BRIDGE_UNAVAILABLE, described separately from request timeouts.
            const err = /** @type {NodeJS.ErrnoException & { details?: Record<string, unknown> }} */ (error);
            if (err && typeof err === "object" && !err.details)
                err.details = { method, transportError: err.code || "transport" };
            reject(err);
        });
        request.end(body);
    });
}

// Timeout errors report the effective (clamped) timeout budget and start time so agents can judge elapsed time and
// recovery.
function requestBudget(method, timeoutMs) {
    let defaultMs = DRIVER_SETUP_METHODS.has(method) ? 360000 : 20000;
    if (method === "config.set") defaultMs = 120000;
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
    isReadOnlyMethod,
    READ_ONLY_METHODS,
    OBSERVATION_METHODS,
    DRIVER_SETUP_METHODS,
    STATUS_QUERY_FOR,
    DIAGNOSTICS,
    RENDERINGS,
    renderSuggestions
};
