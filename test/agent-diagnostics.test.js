"use strict";
// Agent Bridge client diagnostic context and degradation evidence. Covers a hanging request (transport timeout), a
// refused connection, a late state change, different recovery for read-only and state-changing timeouts, server
// diagnostics taking precedence over client templates, older error objects without the newer details, and diagnostics
// never leaking the token. Normal tests need no OpenOCD, probe or network: a local net/http black hole and a closed
// port simulate the transport.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const net = require("net");
const http = require("http");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { debugStartupTimeoutMs, DEBUG_STATE_WAIT_MS } = require("../src/debug/timeouts");
const {
    call,
    callVia,
    diagnosticForError,
    isReadOnlyMethod,
    DIAGNOSTICS,
    RENDERINGS,
    renderSuggestions
} = require("../src/agent/client");

// A server that accepts connections but never responds, to trigger client transport timeouts (hanging request / late
// state change).
function startBlackholeServer() {
    return new Promise((resolve) => {
        const sockets = new Set();
        const server = net.createServer((socket) => {
            sockets.add(socket);
            socket.on("close", () => sockets.delete(socket));
            // Deliberately writes no response so the client socket times out idle.
        });
        server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, sockets }));
    });
}

// Closed right after binding, giving a port almost certainly nobody listens on, to trigger ECONNREFUSED.
function reserveClosedPort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-agent-diagnostics-"));
const registry = path.join(workspace, "registry");
const instanceId = "a".repeat(32);
const entry = path.join(registry, `${instanceId}.json`);
process.env.EMBERPROBE_BRIDGE_REGISTRY = registry;
function patchDescriptor(port, token) {
    fs.mkdirSync(registry, { recursive: true });
    fs.writeFileSync(
        entry,
        JSON.stringify({
            protocol: 2,
            instanceId,
            host: "127.0.0.1",
            port,
            token,
            pid: process.pid,
            primaryWorkspace: workspace,
            workspaceFolders: [workspace]
        })
    );
}
function unpatchDescriptor() {
    fs.rmSync(entry, { force: true });
}

(async () => {
    const TOKEN = "super-secret-bridge-token";

    try {
        // Method classes: read-only may be retried once under the same preconditions; everything else is state-changing
        assert.strictEqual(isReadOnlyMethod("config.get"), true);
        assert.strictEqual(isReadOnlyMethod("variables.read"), false, "a hardware read may configure its USB driver");
        assert.strictEqual(isReadOnlyMethod("debug.status"), true);
        assert.strictEqual(isReadOnlyMethod("config.set"), false);
        assert.strictEqual(isReadOnlyMethod("debug.start"), false);
        assert.strictEqual(isReadOnlyMethod("peripherals.write"), false);
        assert.strictEqual(
            isReadOnlyMethod("some.future.method"),
            false,
            "unknown methods are treated as state-changing"
        );

        await scenario(
            "Skill and MCP debug starts cover preparation, boosted TCP transfers and state confirmation",
            async () => {
                patchDescriptor(1, TOKEN);
                const request = http.request;
                const captured = [];
                const stop = new Error("Captured Bridge request");
                try {
                    http.request = (options) => {
                        captured.push(options.timeout);
                        throw stop;
                    };
                    await assert.rejects(call(workspace, "chip.read", {}), stop);
                    await assert.rejects(call(workspace, "debug.start", {}), stop);
                    await assert.rejects(callVia({ name: "mcp" }, workspace, "debug.start", {}), stop);
                    await assert.rejects(call(workspace, "debug.start", {}, 2345), stop);
                } finally {
                    http.request = request;
                    unpatchDescriptor();
                }
                const [setup, skillStart, mcpStart, explicit] = captured;
                const startup = debugStartupTimeoutMs({
                    __emberprobeBackendKind: "tcp",
                    __emberprobeDownloadSpeedKhz: 4000
                });
                assert.ok(skillStart >= setup + startup + DEBUG_STATE_WAIT_MS);
                assert.strictEqual(mcpStart, skillStart);
                assert.strictEqual(explicit, 2345);
            }
        );

        // Hanging request: the transport timeout carries the method name, effective budget and elapsed time
        const blackhole = await startBlackholeServer();
        let timeoutError;
        patchDescriptor(blackhole.port, TOKEN);
        try {
            await call(workspace, "config.set", { values: { mcu: "stm32f4x.cfg" } }, 1000);
        } catch (error) {
            timeoutError = error;
        } finally {
            unpatchDescriptor();
        }
        assert.ok(timeoutError, "a hanging request must time out and reject");
        assert.strictEqual(timeoutError.code, "BRIDGE_TIMEOUT");
        assert.strictEqual(timeoutError.details.method, "config.set");
        assert.strictEqual(timeoutError.details.timeoutMs, 1000, "reports the actual (clamped) timeout budget");
        assert.ok(Number.isFinite(timeoutError.details.elapsedMs) && timeoutError.details.elapsedMs >= 0);
        for (const socket of blackhole.sockets) socket.destroy();
        blackhole.server.close();

        // A driver-capable hardware call checks the read-only inventory after a transport timeout.
        const methods = [];
        const statusServer = http.createServer((request, response) => {
            const chunks = [];
            request.on("data", (part) => chunks.push(part));
            request.on("end", () => {
                const { method } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                methods.push(method);
                if (method === "probe.list") {
                    response.writeHead(200, { "Content-Type": "application/json" });
                    response.end(JSON.stringify({ ok: true, result: { available: true, devices: [] } }));
                }
            });
        });
        await new Promise((resolve) => statusServer.listen(0, "127.0.0.1", resolve));
        patchDescriptor(statusServer.address().port, TOKEN);
        let driverTimeout;
        try {
            await call(workspace, "chip.read", {}, 1000);
        } catch (error) {
            driverTimeout = error;
        } finally {
            unpatchDescriptor();
            statusServer.close();
        }
        assert.strictEqual(driverTimeout?.code, "BRIDGE_TIMEOUT");
        assert.deepStrictEqual(methods, ["chip.read", "probe.list"], "do not replay the hardware request");
        assert.deepStrictEqual(driverTimeout.details.driverInventory, { available: true, devices: [] });

        // State-changing timeout: unknown result, never claimed cancelled, never resent automatically, with a hint to
        // query the actual state
        await scenario("Build timeouts and paused snapshots point to the correct recovery actions", () => {
            const build = diagnosticForError({ code: "BRIDGE_TIMEOUT" }, { operation: "project.build" });
            assert.equal(build.error.details.resultUnknown, true);
            assert.deepEqual(build.error.actions, [{ method: "build.status" }]);
            const snapshot = diagnosticForError({ code: "DEBUG_SESSION_NOT_ACTIVE" }, { operation: "debug.snapshot" });
            assert.deepEqual(snapshot.error.actions, [{ method: "debug.start" }]);
        });
        const stateChangeDiag = diagnosticForError(timeoutError, { operation: "config.set" });
        assert.strictEqual(stateChangeDiag.error.details.resultUnknown, true);
        assert.strictEqual(
            stateChangeDiag.error.retryable,
            false,
            "state-changing timeouts are not retried automatically"
        );
        const stateText = JSON.stringify(stateChangeDiag.error.suggestedActions);
        assert.ok(stateText.includes("config.get"), "suggests checking the actual state with a query method");
        assert.ok(!stateText.includes("采样"), "a generic timeout is not presented as a busy probe");
        assert.ok(!stateChangeDiag.error.likelyCause.includes("采样"));
        assert.ok(
            !JSON.stringify(stateChangeDiag).includes("已取消") &&
                !JSON.stringify(stateChangeDiag).includes("cancelled"),
            "a timeout never claims the request was cancelled"
        );
        assert.ok(!JSON.stringify(stateChangeDiag).includes(TOKEN), "diagnostics never leak the Bridge token");

        // Read-only timeout: one retry under the same preconditions is allowed, and resultUnknown is false
        const readOnlyDiag = diagnosticForError(
            Object.assign(new Error("Agent Bridge request timed out"), {
                code: "BRIDGE_TIMEOUT",
                details: { method: "config.get", timeoutMs: 20000, elapsedMs: 20001 }
            }),
            { operation: "config.get" }
        );
        assert.strictEqual(readOnlyDiag.error.retryable, true);
        assert.strictEqual(readOnlyDiag.error.details.resultUnknown, false);
        assert.ok(!JSON.stringify(readOnlyDiag).includes("采样"));

        // Refused connection: described differently from a timeout, keeping the original transport error code without
        // leaking the token
        const closedPort = await reserveClosedPort();
        let connError;
        patchDescriptor(closedPort, TOKEN);
        try {
            await call(workspace, "config.get", {});
        } catch (error) {
            connError = error;
        } finally {
            unpatchDescriptor();
        }
        assert.ok(connError, "a refused connection rejects");
        const connDiag = diagnosticForError(connError, { operation: "config.get" });
        assert.strictEqual(connDiag.error.code, "BRIDGE_UNAVAILABLE");
        assert.strictEqual(connDiag.error.details.transportError, "ECONNREFUSED");
        assert.strictEqual(connDiag.error.details.method, "config.get");
        assert.notStrictEqual(
            connDiag.error.code,
            "BRIDGE_TIMEOUT",
            "connection failures and request timeouts are different errors"
        );
        assert.ok(!JSON.stringify(connDiag).includes(TOKEN), "connection failure diagnostics never leak the token");

        // Specific server diagnostics take precedence over the client's default template
        const serverDiag = diagnosticForError(
            Object.assign(new Error("probe busy"), {
                code: "PROBE_BUSY",
                likelyCause: "扩展返回的具体原因",
                suggestedActions: ["扩展返回的具体动作"],
                details: { activeOperation: "debug", debugState: "running" }
            }),
            { operation: "debug.start" }
        );
        assert.strictEqual(serverDiag.error.likelyCause, "扩展返回的具体原因");
        assert.deepStrictEqual(serverDiag.error.suggestedActions, ["扩展返回的具体动作"]);
        assert.strictEqual(serverDiag.error.details.activeOperation, "debug");

        // Older error objects without the newer details are still handled
        const bareDiag = diagnosticForError(Object.assign(new Error("timed out"), { code: "BRIDGE_TIMEOUT" }));
        assert.strictEqual(bareDiag.error.code, "BRIDGE_TIMEOUT");
        assert.strictEqual(
            bareDiag.error.details.resultUnknown,
            true,
            "without a method context the state counts as unknown"
        );
        assert.strictEqual(bareDiag.error.retryable, false);
        assert.ok(!JSON.stringify(bareDiag).includes("采样"));
        assert.ok(Array.isArray(bareDiag.error.suggestedActions) && bareDiag.error.suggestedActions.length > 0);
        assert.ok(bareDiag.error.suggestedActions.some((text) => text.includes("对应的状态查询工具")));

        const inactive = Object.assign(new Error("no session"), { code: "DEBUG_SESSION_NOT_ACTIVE" });
        const mcpView = diagnosticForError(inactive, { operation: "debug.control" });
        assert.deepStrictEqual(mcpView.error.suggestedActions, [
            "使用 debug_control（action: start/attach） 启动调试后重试。"
        ]);
        assert.deepStrictEqual(mcpView.error.actions, [{ method: "debug.start" }]);
        const timeoutView = diagnosticForError(timeoutError, {
            operation: "config.set",
            methodLabel: (method) => method.replace(/\./g, "_")
        });
        assert.ok(timeoutView.error.suggestedActions.some((text) => text.includes("先用 config_get 核对")));
        assert.deepStrictEqual(timeoutView.error.actions, [{ method: "config.get" }]);
        // The diagnostics table no longer contains CLI syntax; every placeholder resolves to a tool or parameter
        for (const [code, preset] of Object.entries(DIAGNOSTICS)) {
            for (const text of preset[2]) {
                assert.ok(!/mcu-[a-z-]+ --|(^|\s)--[a-z]/.test(text.replace("udevadm control --reload", "")), code);
                for (const [, key] of text.matchAll(/\{\{([a-zA-Z]+)\}\}/g)) assert.ok(RENDERINGS[key], key);
            }
            const rendered = diagnosticForError({ code });
            assert.ok(!JSON.stringify(rendered).includes("{{"), `${code} leaves an unrendered token`);
        }
        assert.deepStrictEqual(renderSuggestions(["{{unknown}} {{method:}}"]).suggestedActions, [
            "{{unknown}} 对应的状态查询工具"
        ]);
        for (const code of [
            "BACKEND_UNSUPPORTED",
            "BACKEND_BLOCKED",
            "PROBE_CONFIGURATION_BUSY",
            "FLASH_CONFIRMATION_REQUIRED",
            "PROBE_RS_NOT_INSTALLED",
            "XRDAP_UNSUPPORTED_PLAN",
            "RTT_XRDAP_UNSUPPORTED",
            "CONTEXT_STALE",
            "PROBE_TARGET_MISMATCH",
            "PROJECT_NOT_EMPTY",
            "PROJECT_TOOL_REQUIRED",
            "flash.buildFailed",
            "CUBEMX2_COMMAND_FAILED",
            "CUBEMX2_OPERATION_INVALID",
            "SVD_CANDIDATE_AMBIGUOUS",
            "SVD_LICENSE_REQUIRED",
            "RTT_WAIT_LIMIT_EXCEEDED"
        ]) {
            const diag = diagnosticForError({ code });
            assert.notStrictEqual(diag.error.category, "unknown", `${code} must have a known diagnostic category`);
        }
        const flashConfirm = diagnosticForError({ code: "FLASH_CONFIRMATION_REQUIRED" });
        assert.ok(
            !flashConfirm.error.likelyCause.includes("probe-rs"),
            "FLASH_CONFIRMATION_REQUIRED must be backend-agnostic"
        );
        assert.ok(flashConfirm.error.suggestedActions.some((text) => text.includes("debug_control（action: attach）")));

        // PROBE_TARGET_MISMATCH classifies all-zero sleep/fault readings differently from real chip changes
        const sleepMismatch = diagnosticForError({
            code: "PROBE_TARGET_MISMATCH",
            details: {
                field: "idcode",
                expected: { cpuid: "410FC241", idcode: "10076413", uid: "00112233445566778899AABB" },
                observed: { cpuid: "410FC241", idcode: "00000000", uid: "000000000000000000000000" }
            }
        });
        assert.strictEqual(sleepMismatch.error.details.mismatchKind, "suspected_sleep_or_bus_fault");
        assert.strictEqual(sleepMismatch.error.category, "target_connection");
        assert.strictEqual(sleepMismatch.error.retryable, true);
        assert.ok(sleepMismatch.error.likelyCause.includes("低功耗"));

        const boardSwap = diagnosticForError({
            code: "PROBE_TARGET_MISMATCH",
            details: {
                field: "uid",
                expected: { cpuid: "410FC241", idcode: "10076413", uid: "00112233445566778899AABB" },
                observed: { cpuid: "410FC241", idcode: "10076413", uid: "AABBCCDDEEFF001122334455" }
            }
        });
        assert.strictEqual(boardSwap.error.details.mismatchKind, "different_chip");
        assert.strictEqual(boardSwap.error.category, "user_decision");
        assert.strictEqual(boardSwap.error.retryable, false);
        assert.ok(boardSwap.error.suggestedActions.some((text) => text.includes("rebindTarget: true")));

        // Automated coverage gate: every service/hardware error code under src/ must resolve to a non-unknown category.
        await scenario("All non-webview src/ error codes have explicit diagnostics", () => {
            const srcRoot = path.join(__dirname, "..", "src");
            const walk = (dir) => {
                let out = [];
                for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, item.name);
                    if (item.isDirectory()) {
                        if (full !== path.join(srcRoot, "webview")) out = out.concat(walk(full));
                    } else if (item.name.endsWith(".js")) out.push(full);
                }
                return out;
            };
            const patterns = [
                /code:\s*"([A-Za-z][A-Za-z0-9_.-]+)"/g,
                /\.code\s*=\s*"([A-Za-z][A-Za-z0-9_.-]+)"/g,
                /failure\(\s*"([A-Za-z][A-Za-z0-9_.-]+)"/g,
                /failure\([^,)]+,\s*"([A-Z][A-Z0-9_]+)"/g,
                /\bfail\(\s*"([A-Z][A-Z0-9_]+)"/g,
                /\bfail\([^,)]+,\s*"([A-Z][A-Z0-9_]+)"/g,
                /\berror\([^,)]+,\s*"([A-Z][A-Z0-9_]+)"/g,
                /\binvalid\([^,)]+,\s*"([A-Z][A-Z0-9_]+)"/g,
                /[A-Za-z]*Error\(\s*"([A-Z][A-Z0-9_]+|deployment\.[A-Za-z0-9_]+)"/g,
                /[A-Za-z]*Error\([^;)]+,\s*"([A-Z][A-Z0-9_]+)"/g,
                /backendError\(\s*"([A-Za-z][A-Za-z0-9_.-]+)"/g,
                /connectionError\(\s*"([A-Za-z][A-Za-z0-9_.-]+)"/g,
                /createBuildError\(\s*"([A-Za-z][A-Za-z0-9_.-]+)"/g,
                /deploymentError\(\s*"([A-Za-z][A-Za-z0-9_.-]+)"/g
            ];
            const nonErrors = new Set(["OK", "size", "backend_exited", "UNKNOWN_ERROR", "ERROR"]);
            const missing = [];
            for (const file of walk(srcRoot)) {
                const text = fs.readFileSync(file, "utf8");
                for (const re of patterns) {
                    let match;
                    while ((match = re.exec(text))) {
                        const code = match[1];
                        if (nonErrors.has(code)) continue;
                        if (diagnosticForError({ code }).error.category === "unknown") {
                            missing.push(`${code} (${path.relative(srcRoot, file)})`);
                        }
                    }
                }
            }
            assert.deepStrictEqual(
                [...new Set(missing)],
                [],
                "Every service error code must be categorized in DIAGNOSTICS"
            );
        });

        const forbidden = diagnosticForError({ code: "CONFIG_KEY_FORBIDDEN" });
        assert.ok(forbidden.error.likelyCause.includes("probeRsChip"));
        assert.ok(!forbidden.error.likelyCause.includes("openocdPath"));

        await scenario("Classify deployment profile errors and guide OpenOCD script naming without prefixes", () => {
            const { deploymentError } = require("../src/deployment/schema");
            const reqErr = deploymentError("deployment.profileRequired");
            assert.strictEqual(reqErr.code, "deployment.profileRequired");
            const reqDiag = diagnosticForError(reqErr, { operation: "deployment.plan" });
            assert.strictEqual(reqDiag.error.category, "configuration");
            assert.ok(reqDiag.error.suggestedActions[0].includes("flash_plan({ elf })"));

            const missErr = deploymentError("deployment.profileMissing", "default");
            assert.strictEqual(missErr.code, "deployment.profileMissing");
            const missDiag = diagnosticForError(missErr, { operation: "deployment.plan" });
            assert.strictEqual(missDiag.error.category, "configuration");
            assert.ok(missDiag.error.suggestedActions[0].includes("flash_plan({ elf })"));

            const mcuDiag = diagnosticForError({ code: "INVALID_MCU" });
            assert.ok(mcuDiag.error.suggestedActions[0].includes("不带 target/ 前缀"));
            const dbgDiag = diagnosticForError({ code: "INVALID_DEBUGGER" });
            assert.ok(dbgDiag.error.suggestedActions[0].includes("不带 interface/ 前缀"));

            for (const code of [
                "WRITE_VERIFY_FAILED",
                "PERIPHERAL_WRITE_VERIFY_FAILED",
                "RTT_INPUT_BUSY",
                "DEBUG_CONTROL_TIMEOUT",
                "DEBUG_CONTROL_BUSY"
            ]) {
                assert.strictEqual(
                    diagnosticForError({ code }).error.retryable,
                    false,
                    `${code} must not advertise retryable: true`
                );
            }
            const flashConfirm = diagnosticForError(
                { code: "FLASH_CONFIRMATION_REQUIRED" },
                { operation: "flash.execute" }
            );
            assert.strictEqual(flashConfirm.error.category, "user_decision");
            assert.ok(flashConfirm.error.suggestedActions[0].includes("flash_program"));
            const debugConfirm = diagnosticForError(
                { code: "FLASH_CONFIRMATION_REQUIRED" },
                { operation: "debug.start" }
            );
            assert.ok(debugConfirm.error.suggestedActions[0].includes("attach"));
        });

        console.log("Agent diagnostics tests passed");
    } finally {
        unpatchDescriptor();
        fs.rmSync(workspace, { recursive: true, force: true });
    }
})().catch((error) => {
    unpatchDescriptor();
    console.error(error);
    process.exitCode = 1;
});
