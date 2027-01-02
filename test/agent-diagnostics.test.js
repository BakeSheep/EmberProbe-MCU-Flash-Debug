"use strict";
// Agent Bridge client diagnostic context and degradation evidence. Covers hanging requests (transport timeout),
// refused connections, different recovery for read-only vs state-changing timeouts, throw-site hint precedence,
// core diagnostics, prefix-based category inference, compact MCP error envelopes, and token redaction.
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
    inferCategory,
    DIAGNOSTICS
} = require("../src/agent/client");
const results = require("../src/mcp/results");

function startBlackholeServer() {
    return new Promise((resolve) => {
        const sockets = new Set();
        const server = net.createServer((socket) => {
            sockets.add(socket);
            socket.on("close", () => sockets.delete(socket));
        });
        server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, sockets }));
    });
}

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
            protocol: require("../src/agent/bridgeLocator").BRIDGE_PROTOCOL,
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
        // Method classes: read-only may be retried once under the same preconditions; everything else is state-changing.
        assert.strictEqual(isReadOnlyMethod("workspace.status"), true);
        assert.strictEqual(isReadOnlyMethod("config.get"), true);
        assert.strictEqual(isReadOnlyMethod("debug.status"), true);
        assert.strictEqual(isReadOnlyMethod("variables.read"), false, "a hardware read may configure its USB driver");
        assert.strictEqual(isReadOnlyMethod("workspace.config"), false);
        assert.strictEqual(isReadOnlyMethod("workspace.sync"), false);
        assert.strictEqual(isReadOnlyMethod("debug.start"), false);
        assert.strictEqual(isReadOnlyMethod("peripherals.write"), false);
        assert.strictEqual(
            isReadOnlyMethod("some.future.method"),
            false,
            "unknown methods are treated as state-changing"
        );

        await scenario("MCP debug starts cover preparation, boosted TCP transfers and state confirmation", async () => {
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
            const [setup, directStart, mcpStart, explicit] = captured;
            const startup = debugStartupTimeoutMs({
                __emberprobeBackendKind: "tcp",
                __emberprobeDownloadSpeedKhz: 4000
            });
            assert.ok(directStart >= setup + startup + DEBUG_STATE_WAIT_MS);
            assert.strictEqual(mcpStart, directStart);
            assert.strictEqual(explicit, 2345);
        });

        // Hanging request: transport timeout carries method name, effective budget and elapsed time.
        const blackhole = await startBlackholeServer();
        let timeoutError;
        patchDescriptor(blackhole.port, TOKEN);
        try {
            await call(workspace, "workspace.config", { mcu: "stm32f4x.cfg" }, 1000);
        } catch (error) {
            timeoutError = error;
        } finally {
            unpatchDescriptor();
        }
        assert.ok(timeoutError, "a hanging request must time out and reject");
        assert.strictEqual(timeoutError.code, "BRIDGE_TIMEOUT");
        assert.strictEqual(timeoutError.details.method, "workspace.config");
        assert.strictEqual(timeoutError.details.timeoutMs, 1000);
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

        // State-changing timeout: unknown result, never claimed cancelled, never retried automatically.
        const stateChangeDiag = diagnosticForError(timeoutError, { operation: "workspace.config" });
        assert.strictEqual(stateChangeDiag.error.details.resultUnknown, true);
        assert.strictEqual(stateChangeDiag.error.retryable, false);
        assert.ok(stateChangeDiag.error.hint.includes("workspace.status"));
        const labeledDiag = diagnosticForError(timeoutError, {
            operation: "workspace.config",
            methodLabel: (m) => m.replace(/\./g, "_")
        });
        assert.ok(labeledDiag.error.hint.includes("workspace_status"));
        assert.ok(!JSON.stringify(stateChangeDiag).toLowerCase().includes("cancelled"));
        assert.ok(!JSON.stringify(stateChangeDiag).includes(TOKEN), "diagnostics never leak the Bridge token");

        // Read-only timeout: retryable is true and resultUnknown is false.
        const readOnlyDiag = diagnosticForError(
            Object.assign(new Error("Agent Bridge request timed out"), {
                code: "BRIDGE_TIMEOUT",
                details: { method: "workspace.status", timeoutMs: 20000, elapsedMs: 20001 }
            }),
            { operation: "workspace.status" }
        );
        assert.strictEqual(readOnlyDiag.error.retryable, true);
        assert.strictEqual(readOnlyDiag.error.details.resultUnknown, false);

        // Refused connection is distinct from timeout and preserves transport error without leaking token.
        const closedPort = await reserveClosedPort();
        let connError;
        patchDescriptor(closedPort, TOKEN);
        try {
            await call(workspace, "workspace.status", {});
        } catch (error) {
            connError = error;
        } finally {
            unpatchDescriptor();
        }
        assert.ok(connError, "a refused connection rejects");
        const connDiag = diagnosticForError(connError, { operation: "workspace.status" });
        assert.strictEqual(connDiag.error.code, "BRIDGE_UNAVAILABLE");
        assert.strictEqual(connDiag.error.details.transportError, "ECONNREFUSED");
        assert.strictEqual(connDiag.error.details.method, "workspace.status");
        assert.ok(!JSON.stringify(connDiag).includes(TOKEN));

        // Throw-site hint takes precedence over default core hint.
        const serverDiag = diagnosticForError(
            Object.assign(new Error("probe busy"), {
                code: "PROBE_BUSY",
                hint: "Stop the active debug session before flashing.",
                details: { activeOperation: "debug", debugState: "running" }
            }),
            { operation: "debug.start" }
        );
        assert.strictEqual(serverDiag.error.hint, "Stop the active debug session before flashing.");
        assert.strictEqual(serverDiag.error.details.activeOperation, "debug");

        // Bare BRIDGE_TIMEOUT without operation context still marks resultUnknown.
        const bareDiag = diagnosticForError(Object.assign(new Error("timed out"), { code: "BRIDGE_TIMEOUT" }));
        assert.strictEqual(bareDiag.error.code, "BRIDGE_TIMEOUT");
        assert.strictEqual(bareDiag.error.details.resultUnknown, true);
        assert.strictEqual(bareDiag.error.retryable, false);
        assert.ok(bareDiag.error.hint);

        await scenario("Keep core diagnostics lean, English, and free of template placeholders", () => {
            const entries = Object.entries(DIAGNOSTICS);
            assert.ok(entries.length >= 20 && entries.length <= 50, `unexpected DIAGNOSTICS size: ${entries.length}`);
            for (const [code, [category, hint, retryable]] of entries) {
                assert.strictEqual(typeof category, "string", code);
                assert.strictEqual(typeof hint, "string", code);
                assert.strictEqual(typeof retryable, "boolean", code);
                assert.ok(!hint.includes("{{"), `${code} must not contain template placeholders`);
                assert.ok(!/mcu-[a-z-]+ --/.test(hint), `${code} must not contain retired CLI syntax`);
            }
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
        });

        await scenario("Infer error categories from prefixes and throw-site metadata", () => {
            const expected = {
                BRIDGE_UNAVAILABLE: "connection",
                PROBE_NOT_CONNECTED: "target_connection",
                DEBUG_NOT_PAUSED: "debug_state",
                FLASH_CONFIRMATION_REQUIRED: "user_decision",
                CUBEMX_IOC_MISSING: "cubemx",
                CUBEMX2_COMMAND_FAILED: "cubemx",
                SVD_CANDIDATE_AMBIGUOUS: "peripherals",
                RTT_WAIT_LIMIT_EXCEEDED: "resource_conflict",
                INVALID_PARAMS: "input",
                PATH_OUTSIDE_WORKSPACE: "configuration",
                CONFIG_KEY_FORBIDDEN: "permission",
                ELF_NOT_CONFIGURED: "firmware",
                FAULT_READ_UNSUPPORTED: "backend",
                "deployment.profileRequired": "configuration",
                SOME_FUTURE_UNKNOWN_CODE: "error"
            };
            for (const [code, category] of Object.entries(expected)) {
                assert.strictEqual(inferCategory(code), category, `${code} -> ${category}`);
            }
        });

        await scenario(
            "Apply dynamic rules for FLASH_CONFIRMATION_REQUIRED, PROBE_TARGET_MISMATCH, and native sessions",
            () => {
                const flashConfirm = diagnosticForError(
                    { code: "FLASH_CONFIRMATION_REQUIRED" },
                    { operation: "flash.execute" }
                );
                assert.strictEqual(flashConfirm.error.category, "user_decision");
                assert.ok(!flashConfirm.error.hint.includes("probe-rs"), "must stay backend-agnostic");
                assert.ok(flashConfirm.error.hint.includes("flash_program"));

                const debugConfirm = diagnosticForError(
                    { code: "FLASH_CONFIRMATION_REQUIRED" },
                    { operation: "debug.start" }
                );
                assert.ok(debugConfirm.error.hint.includes("attach"));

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
                assert.ok(boardSwap.error.hint.includes("rebindTarget: true"));

                const nativeOnly = diagnosticForError(
                    { code: "DEBUG_SESSION_NOT_ACTIVE" },
                    { operation: "rtos.snapshot" }
                );
                assert.ok(nativeOnly.error.hint.includes("native emberprobe debug session"));
            }
        );

        await scenario("Keep MCP error envelope compact and free of duplicated fields", () => {
            const reply = results.failure(
                Object.assign(new Error("Probe is busy with debug"), { code: "PROBE_BUSY", stage: "acquire" }),
                { tool: "chip_read", action: "chip.read" }
            );
            assert.strictEqual(reply.isError, true);
            const payload = reply.structuredContent;
            assert.strictEqual(payload.ok, false);
            assert.strictEqual(payload.tool, "chip_read");
            assert.strictEqual(payload.action, "chip.read");
            assert.strictEqual(payload.stage, "acquire");
            assert.strictEqual(payload.status, "error");
            assert.strictEqual(payload.type, undefined);
            assert.strictEqual(payload.operation, undefined);
            assert.strictEqual(payload.nextActions, undefined);
            assert.strictEqual(payload.error.likelyCause, undefined);
            assert.strictEqual(payload.error.suggestedActions, undefined);
            assert.strictEqual(payload.error.code, "PROBE_BUSY");
            assert.ok(payload.error.hint);
            const bytes = Buffer.byteLength(reply.content[0].text, "utf8");
            assert.ok(bytes <= 450, `standard error envelope (${bytes} B) exceeds 450 B budget`);
            assert.deepStrictEqual(JSON.parse(reply.content[0].text), payload);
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
