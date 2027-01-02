"use strict";

const fs = require("fs");
const path = require("path");
const { DEBUG_STATE_WAIT_MS } = require("../debug/timeouts");
const { normalizeFileIdentity, leavesDirectory } = require("../fileIdentity");

function sourcePath(breakpoint) {
    return breakpoint?.location?.uri?.fsPath || "";
}

function sourceLine(breakpoint) {
    const line = breakpoint?.location?.range?.start?.line ?? breakpoint?.location?.range?.line;
    return Number.isInteger(line) ? line + 1 : null;
}

function sourceColumn(breakpoint) {
    const column = breakpoint?.location?.range?.start?.character ?? breakpoint?.location?.range?.character;
    return Number.isInteger(column) ? column + 1 : null;
}

function breakpointKind(breakpoint) {
    if (sourcePath(breakpoint)) return "source";
    if (typeof breakpoint?.functionName === "string") return "function";
    return "unknown";
}

function describeBreakpoint(breakpoint) {
    const type = breakpointKind(breakpoint);
    const common = {
        type,
        enabled: breakpoint.enabled !== false,
        condition: breakpoint.condition || "",
        hitCondition: breakpoint.hitCondition || "",
        logMessage: breakpoint.logMessage || ""
    };
    if (type === "source")
        return {
            ...common,
            file: sourcePath(breakpoint),
            line: sourceLine(breakpoint),
            column: sourceColumn(breakpoint)
        };
    if (type === "function") return { ...common, function: breakpoint.functionName };
    return common;
}

function error(message, code, details) {
    return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

class DebugControlService {
    constructor(options = {}) {
        this.vscode = options.vscode;
        this.debugBridge = options.debugBridge;
        this.workspaceProvider = options.workspaceProvider;
        this.startDebug = options.startDebug;
        // Optional: compares the configured ELF with the firmware EmberProbe last programmed, for attach results
        this.firmwareConsistency = options.firmwareConsistency || null;
        this.waitForRelease = options.waitForRelease || (() => undefined);
        this.platform = options.platform || process.platform;
        this.attachSettleTimeoutMs = options.attachSettleTimeoutMs ?? DEBUG_STATE_WAIT_MS;
        this.controlInFlight = null;
    }

    status() {
        return this.debugBridge.agentStatus();
    }

    // params.attach: attach to the running firmware (halt only, no reset or download) instead of a launch
    async start(params = {}) {
        if (params.attach !== undefined && typeof params.attach !== "boolean")
            throw error("attach must be boolean", "INVALID_DEBUG_START");
        const attach = params.attach === true;
        const current = this.status();
        if (current.state === "running" || current.state === "paused") return { alreadyActive: true, status: current };
        if (current.state === "conflict")
            throw error("Multiple debugger sessions match this workspace", "DEBUG_SESSION_CONFLICT");
        const started = await this.startDebug({ attach });
        if (!started) throw error("debugger did not start", "DEBUG_START_FAILED");
        let status = await this.debugBridge.waitForState(
            (next) => next.state === "running" || next.state === "paused" || next.state === "conflict",
            DEBUG_STATE_WAIT_MS
        );
        if (status.state === "conflict")
            throw error("Multiple debugger sessions match this workspace", "DEBUG_SESSION_CONFLICT");
        if (!attach) return { alreadyActive: false, status };
        // Attach halts the target on configurationDone; wait for the initial stop instead of returning the
        // transient pre-halt "running" state emitted when the debug session first registers.
        if (status.state === "running") {
            status = await this.debugBridge.waitForState(
                (next) => next.state === "paused" || next.state === "conflict" || next.state === "none",
                this.attachSettleTimeoutMs
            );
            if (status.state === "conflict")
                throw error("Multiple debugger sessions match this workspace", "DEBUG_SESSION_CONFLICT");
            if (status.state === "none")
                throw error("debugger exited before attach halted the target", "DEBUG_START_FAILED");
        }
        // Attach programs nothing, so source lines and symbols are only right when the target runs this ELF
        const consistency = this.firmwareConsistency ? await this.firmwareConsistency() : {};
        return { alreadyActive: false, mode: "attach", status, ...consistency };
    }

    async control(params = {}) {
        const action = String(params.action || "").trim();
        if (this.controlInFlight)
            throw error("Another debug control action is still in progress", "DEBUG_CONTROL_BUSY", {
                action,
                activeAction: this.controlInFlight
            });
        if (params.threadId !== undefined && (!Number.isInteger(params.threadId) || params.threadId < 1))
            throw error("threadId must be a positive integer", "INVALID_DEBUG_THREAD");
        this.controlInFlight = action;
        try {
            return await this._control(action, params.threadId);
        } finally {
            if (this.controlInFlight === action) this.controlInFlight = null;
        }
    }

    async _control(action, threadId) {
        if (action !== "stop") return this.debugBridge.control(action, threadId);
        const session = this.debugBridge.assertUniqueSession();
        const before = this.status();
        const stopped = await this.vscode.debug.stopDebugging(session);
        if (stopped === false) throw error("VS Code refused to stop the debugger session", "DEBUG_STOP_FAILED");
        await this.debugBridge.waitForState(() => !this.debugBridge.allSessions.has(session.id), 10000);
        // The session leaves the bridge before its OpenOCD server exits; resolve only once the probe is free.
        await this.waitForRelease(session);
        // Session termination cannot confirm that the target resumed.
        return { action, before, status: this.status(), targetState: "unknown" };
    }

    _workspaceRoot() {
        const workspace = this.workspaceProvider();
        if (!workspace) throw error("No workspace is open", "NO_WORKSPACE");
        return path.resolve(workspace);
    }

    _sourceLocator(params) {
        const workspace = this._workspaceRoot();
        const requested = String(params.file || "").trim();
        if (!requested) throw error("A source breakpoint requires file", "INVALID_BREAKPOINT");
        const file = path.resolve(workspace, requested);
        const relative = path.relative(workspace, file);
        if (leavesDirectory(relative))
            throw error(
                "Source breakpoint paths must stay inside the current workspace",
                "BREAKPOINT_PATH_OUTSIDE_WORKSPACE"
            );
        if (!fs.existsSync(file) || !fs.statSync(file).isFile())
            throw error(`Source breakpoint file does not exist: ${file}`, "BREAKPOINT_SOURCE_NOT_FOUND");
        const workspaceReal = fs.realpathSync(workspace);
        const fileReal = fs.realpathSync(file);
        if (leavesDirectory(path.relative(workspaceReal, fileReal)))
            throw error(
                "Source breakpoint paths must stay inside the current workspace",
                "BREAKPOINT_PATH_OUTSIDE_WORKSPACE"
            );
        const line = Number(params.line);
        const explicitColumn = params.column !== undefined;
        const column = explicitColumn ? Number(params.column) : 1;
        if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 1)
            throw error("Breakpoint line and column are 1-based positive integers", "INVALID_BREAKPOINT");
        return { type: "source", file: fileReal, line, column, explicitColumn };
    }

    _locator(params) {
        const type = String(params.type || "").trim();
        if (type === "source") return this._sourceLocator(params);
        if (type === "function") {
            const name = String(params.function || "").trim();
            if (!name) throw error("A function breakpoint requires function", "INVALID_BREAKPOINT");
            return { type, function: name };
        }
        throw error(`Unsupported breakpoint type: ${type}`, "INVALID_BREAKPOINT");
    }

    _matches(breakpoint, locator, strictColumn = true) {
        const item = describeBreakpoint(breakpoint);
        if (item.type !== locator.type) return false;
        if (locator.type === "function") return item.function === locator.function;
        // VS Code's Uri.fsPath lowercases the Windows drive letter while a requested path may not.
        const paths = this.platform === "win32" ? path.win32 : path.posix;
        const identity = (file) => normalizeFileIdentity(paths.resolve(file), this.platform);
        const columnMatches = !strictColumn && !locator.explicitColumn ? true : item.column === locator.column;
        return identity(item.file) === identity(locator.file) && item.line === locator.line && columnMatches;
    }

    _create(locator, params, enabled = params.enabled !== false) {
        const condition = params.condition || undefined;
        const hitCondition = params.hitCondition || undefined;
        const logMessage = params.logMessage || undefined;
        if (locator.type === "function")
            return new this.vscode.FunctionBreakpoint(locator.function, enabled, condition, hitCondition, logMessage);
        const location = new this.vscode.Location(
            this.vscode.Uri.file(locator.file),
            new this.vscode.Position(locator.line - 1, locator.column - 1)
        );
        return new this.vscode.SourceBreakpoint(location, enabled, condition, hitCondition, logMessage);
    }

    async listBreakpoints(locator = undefined) {
        const session = this.debugBridge.activeSession;
        const breakpoints = [];
        const known = (this.vscode.debug.breakpoints || [])
            .filter((breakpoint) => !locator || this._matches(breakpoint, locator, false))
            .map((breakpoint) => ({
                breakpoint,
                item: describeBreakpoint(breakpoint)
            }))
            .filter(({ item }) => item.type !== "unknown");
        // Bound host IPC pressure while preserving the user's breakpoint order.
        for (let offset = 0; offset < known.length; offset += 8) {
            await Promise.all(
                known.slice(offset, offset + 8).map(async ({ breakpoint, item }) => {
                    if (session?.getDebugProtocolBreakpoint) {
                        try {
                            const dap = await session.getDebugProtocolBreakpoint(breakpoint);
                            item.verified = dap?.verified ?? null;
                            if (dap?.message) item.message = dap.message;
                            if (Number.isInteger(dap?.line)) item.actualLine = dap.line;
                        } catch {
                            item.verified = null;
                        }
                    }
                })
            );
        }
        // VS Code returns undefined from getDebugProtocolBreakpoint for FunctionBreakpoint (and CLion shim omits it).
        // Query the native EmberProbe adapter directly as authoritative fallback when any breakpoint has verified == null.
        if (
            session?.type === "emberprobe" &&
            typeof session.customRequest === "function" &&
            known.some(({ item }) => item.verified === null || item.verified === undefined)
        ) {
            try {
                const adapter = await session.customRequest("emberprobe.listBreakpoints", {});
                const paths = this.platform === "win32" ? path.win32 : path.posix;
                const identity = (file) => normalizeFileIdentity(paths.resolve(file), this.platform);
                for (const { item } of known) {
                    if (item.verified !== null && item.verified !== undefined) continue;
                    let match = null;
                    if (item.type === "function") {
                        match = (adapter?.functions || []).find(
                            (entry) =>
                                entry.function === item.function && (entry.condition || "") === (item.condition || "")
                        );
                    } else if (item.type === "source") {
                        match = (adapter?.source || []).find(
                            (entry) =>
                                identity(entry.file) === identity(item.file) &&
                                entry.requestedLine === item.line &&
                                (entry.condition || "") === (item.condition || "")
                        );
                    }
                    if (match) {
                        item.verified = match.verified === true;
                        if (match.message && !item.message) item.message = match.message;
                        if (Number.isInteger(match.line) && item.actualLine === undefined) item.actualLine = match.line;
                    }
                }
            } catch {
                // Older adapters or unit-test stubs may not implement emberprobe.listBreakpoints.
            }
        }
        breakpoints.push(...known.map(({ item }) => item));
        return { status: this.status(), breakpoints };
    }

    async updateBreakpoints(params = {}) {
        const action = String(params.action || "").trim();
        if (!new Set(["add", "remove", "enable", "disable"]).has(action))
            throw error(`Unsupported breakpoint action: ${action}`, "INVALID_BREAKPOINT_ACTION");
        const locator = this._locator(params);
        const matches = (this.vscode.debug.breakpoints || []).filter((breakpoint) =>
            this._matches(breakpoint, locator, action === "add" && locator.explicitColumn)
        );
        if (action === "add") {
            if (locator.type === "source" && !locator.explicitColumn && matches.length > 1)
                throw error("Specify a column to edit one of several breakpoints on this line", "INVALID_BREAKPOINT");
            if (!matches.length) {
                this.vscode.debug.addBreakpoints([this._create(locator, params)]);
            } else {
                const existing = describeBreakpoint(matches[0]);
                const nextCondition = params.condition || "";
                const nextHit = params.hitCondition || "";
                const nextLog = params.logMessage || "";
                const changed =
                    !existing.enabled ||
                    (params.condition !== undefined && existing.condition !== nextCondition) ||
                    (params.hitCondition !== undefined && existing.hitCondition !== nextHit) ||
                    (params.logMessage !== undefined && existing.logMessage !== nextLog);
                if (changed) {
                    this.vscode.debug.removeBreakpoints(matches);
                    this.vscode.debug.addBreakpoints([
                        this._create(
                            { ...locator, column: existing.column ?? locator.column },
                            {
                                condition: params.condition !== undefined ? params.condition : existing.condition,
                                hitCondition:
                                    params.hitCondition !== undefined ? params.hitCondition : existing.hitCondition,
                                logMessage: params.logMessage !== undefined ? params.logMessage : existing.logMessage
                            },
                            true
                        )
                    ]);
                }
            }
        } else if (action === "remove") {
            if (matches.length) this.vscode.debug.removeBreakpoints(matches);
        } else {
            const enabled = action === "enable";
            if (matches.length) {
                this.vscode.debug.removeBreakpoints(matches);
                this.vscode.debug.addBreakpoints(
                    matches.map((breakpoint) =>
                        this._create(
                            { ...locator, column: sourceColumn(breakpoint) ?? locator.column },
                            breakpoint,
                            enabled
                        )
                    )
                );
            } else {
                throw error("The requested breakpoint does not exist", "BREAKPOINT_NOT_FOUND", locator);
            }
        }
        return { action, locator, ...(await this.listBreakpoints(locator)) };
    }
}

module.exports = { DebugControlService, describeBreakpoint, breakpointKind };
