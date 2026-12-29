"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { EventEmitter: NodeEventEmitter, once } = require("events");
const { EventEmitter, Disposable, DebugAdapterExecutable } = require("./vscode-shim");

function encodeDapFrame(message) {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

class DapFrameParser extends NodeEventEmitter {
    constructor() {
        super();
        this._buffer = Buffer.alloc(0);
    }

    push(chunk) {
        this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
        while (true) {
            const headerEnd = this._buffer.indexOf("\r\n\r\n");
            if (headerEnd < 0) return;
            const header = this._buffer.subarray(0, headerEnd).toString("ascii");
            const match = /Content-Length:\s*(\d+)/i.exec(header);
            if (!match) {
                this._buffer = this._buffer.subarray(headerEnd + 4);
                this.emit("error", new Error(`Missing Content-Length in DAP header: ${header}`));
                continue;
            }
            const contentLength = Number(match[1]);
            const bodyStart = headerEnd + 4;
            const bodyEnd = bodyStart + contentLength;
            if (this._buffer.length < bodyEnd) return;
            const body = this._buffer.subarray(bodyStart, bodyEnd).toString("utf8");
            this._buffer = this._buffer.subarray(bodyEnd);
            try {
                this.emit("message", JSON.parse(body));
            } catch (error) {
                this.emit("error", error);
            }
        }
    }
}

function matchesType(registeredType, targetType) {
    return registeredType === "*" || registeredType === targetType;
}

function readDebuggerDefinitions(extensionRoot) {
    const definitions = new Map();
    if (!extensionRoot) return definitions;
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"));
        const debuggers = Array.isArray(pkg?.contributes?.debuggers) ? pkg.contributes.debuggers : [];
        for (const entry of debuggers) {
            if (!entry || typeof entry.type !== "string" || !entry.program) continue;
            definitions.set(entry.type, entry);
        }
    } catch {
        // Keep empty definitions if package.json cannot be read.
    }
    return definitions;
}

class DebugBridge {
    /**
     * @param {{ rpc?: any, disconnectTimeoutMs?: number, extensionRoot?: string }} [options]
     */
    constructor(options = {}) {
        this._rpc = options.rpc || null;
        this._disconnectTimeoutMs = options.disconnectTimeoutMs || 3000;
        this._extensionRoot = options.extensionRoot || path.resolve(__dirname, "..", "..");
        this._debuggerDefinitions = readDebuggerDefinitions(this._extensionRoot);
        this._configProviders = [];
        this._descriptorFactories = [];
        this._trackerFactories = [];
        this._sessions = new Map();
        this._activeSession = undefined;
        this._breakpoints = [];
        this._onDidStart = new EventEmitter();
        this._onDidTerminate = new EventEmitter();
        this._onDidChangeBreakpoints = new EventEmitter();
        this.onDidStartDebugSession = this._onDidStart.event;
        this.onDidTerminateDebugSession = this._onDidTerminate.event;
        this.onDidChangeBreakpoints = this._onDidChangeBreakpoints.event;
    }

    get activeDebugSession() {
        return this._activeSession;
    }

    get breakpoints() {
        return [...this._breakpoints];
    }

    registerDebugConfigurationProvider(debugType, provider) {
        const entry = { debugType, provider };
        this._configProviders.push(entry);
        return new Disposable(() => {
            const idx = this._configProviders.indexOf(entry);
            if (idx >= 0) this._configProviders.splice(idx, 1);
        });
    }

    registerDebugAdapterDescriptorFactory(debugType, factory) {
        const entry = { debugType, factory };
        this._descriptorFactories.push(entry);
        return new Disposable(() => {
            const idx = this._descriptorFactories.indexOf(entry);
            if (idx >= 0) this._descriptorFactories.splice(idx, 1);
        });
    }

    registerDebugAdapterTrackerFactory(debugType, factory) {
        const entry = { debugType, factory };
        this._trackerFactories.push(entry);
        return new Disposable(() => {
            const idx = this._trackerFactories.indexOf(entry);
            if (idx >= 0) this._trackerFactories.splice(idx, 1);
        });
    }

    addBreakpoints(items) {
        const added = [];
        for (const item of items || []) {
            if (!this._breakpoints.includes(item)) {
                this._breakpoints.push(item);
                added.push(item);
            }
        }
        if (added.length) this._onDidChangeBreakpoints.fire({ added, removed: [], changed: [] });
    }

    removeBreakpoints(items) {
        const removeSet = new Set(items || []);
        const removed = this._breakpoints.filter((item) => removeSet.has(item));
        if (!removed.length) return;
        this._breakpoints = this._breakpoints.filter((item) => !removeSet.has(item));
        this._onDidChangeBreakpoints.fire({ added: [], removed, changed: [] });
    }

    syncLineBreakpoints(file, breakpoints) {
        const normalizedFile = String(file || "");
        const kept = this._breakpoints.filter((bp) => {
            const bpFile = bp?.location?.uri?.fsPath || "";
            return bpFile !== normalizedFile;
        });
        const next = (Array.isArray(breakpoints) ? breakpoints : []).map((bp) => ({
            id: `clion-bp-${normalizedFile}:${bp.line}`,
            enabled: bp.enabled !== false,
            condition: bp.condition,
            hitCondition: bp.hitCondition,
            logMessage: bp.logMessage,
            location: {
                uri: { fsPath: normalizedFile, scheme: "file", path: normalizedFile.replace(/\\/g, "/") },
                range: {
                    start: { line: Math.max(0, (Number(bp.line) || 1) - 1), character: 0 },
                    end: { line: Math.max(0, (Number(bp.line) || 1) - 1), character: 0 }
                }
            }
        }));
        const removed = this._breakpoints.filter((bp) => !kept.includes(bp));
        this._breakpoints = [...kept, ...next];
        this._onDidChangeBreakpoints.fire({ added: next, removed, changed: [] });
        return { count: next.length };
    }

    _defaultAdapterExecutable(debugType) {
        const entry = this._debuggerDefinitions.get(debugType);
        if (!entry) return undefined;
        const programPath = path.resolve(this._extensionRoot, entry.program);
        const command = !entry.runtime || entry.runtime === "node" ? process.execPath : entry.runtime;
        const runtimeArgs = Array.isArray(entry.runtimeArgs) ? entry.runtimeArgs : [];
        const args = Array.isArray(entry.args) ? entry.args : [];
        return new DebugAdapterExecutable(command, [...runtimeArgs, programPath, ...args]);
    }

    async startDebugging(folder, nameOrConfiguration, _parentSessionOrOptions) {
        const rawConfig =
            typeof nameOrConfiguration === "string"
                ? { type: "emberprobe", request: "launch", name: nameOrConfiguration }
                : { ...(nameOrConfiguration || {}) };
        if (!rawConfig.type) rawConfig.type = "emberprobe";

        let resolvedConfig = rawConfig;
        for (const { debugType, provider } of this._configProviders) {
            if (!matchesType(debugType, rawConfig.type)) continue;
            if (typeof provider.resolveDebugConfiguration === "function") {
                const next = await provider.resolveDebugConfiguration(folder, resolvedConfig);
                if (!next) return false;
                resolvedConfig = next;
            }
            if (typeof provider.resolveDebugConfigurationWithSubstitutedVariables === "function") {
                const next = await provider.resolveDebugConfigurationWithSubstitutedVariables(folder, resolvedConfig);
                if (!next) return false;
                resolvedConfig = next;
            }
        }

        const sessionId = `ep-dbg-${crypto.randomUUID()}`;
        const sessionObj = {
            id: sessionId,
            type: resolvedConfig.type,
            name: resolvedConfig.name || "EmberProbe",
            workspaceFolder: folder,
            configuration: resolvedConfig,
            customRequest: (command, args) => this._sendInternalRequest(sessionId, command, args)
        };

        const defaultExecutable = this._defaultAdapterExecutable(resolvedConfig.type);
        let descriptor = null;
        for (const { debugType, factory } of this._descriptorFactories) {
            if (!matchesType(debugType, resolvedConfig.type)) continue;
            descriptor = await factory.createDebugAdapterDescriptor(sessionObj, defaultExecutable);
            if (descriptor) break;
        }
        if (!descriptor) {
            descriptor = defaultExecutable;
        }
        if (!descriptor) {
            throw new Error(`No debug adapter descriptor factory registered for type "${resolvedConfig.type}"`);
        }
        if (!(descriptor instanceof DebugAdapterExecutable) && !descriptor.command) {
            throw new Error("Only executable stdio debug adapters are supported in CLion host");
        }

        const trackers = [];
        for (const { debugType, factory } of this._trackerFactories) {
            if (!matchesType(debugType, resolvedConfig.type)) continue;
            const tracker = await factory.createDebugAdapterTracker(sessionObj);
            if (tracker) trackers.push(tracker);
        }

        const env = { ...process.env, ...(descriptor.options?.env || {}) };
        const cwd = descriptor.options?.cwd || folder?.uri?.fsPath || process.cwd();
        const child = spawn(descriptor.command, descriptor.args || [], {
            cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            shell: false
        });

        // A failed spawn emits error and close without exit. Do not publish a phantom session.
        await once(child, "spawn");

        const state = {
            id: sessionId,
            session: sessionObj,
            child,
            trackers,
            parser: new DapFrameParser(),
            pendingInternal: new Map(),
            internalSeqBase: 1_000_000,
            externalSeqMap: new Map(),
            nextAdapterSeq: 1,
            stopPromise: null,
            terminated: false
        };
        this._sessions.set(sessionId, state);
        this._activeSession = sessionObj;

        state.parser.on("message", (message) => this._handleAdapterMessage(state, message));
        state.parser.on("error", (error) => {
            for (const tracker of state.trackers) tracker.onError?.(error);
        });
        child.stdout.on("data", (chunk) => state.parser.push(chunk));
        child.stderr.on("data", (chunk) => {
            if (this._rpc) {
                this._rpc.notify("ui.outputAppend", {
                    channel: "EmberProbe DAP",
                    text: chunk.toString("utf8")
                });
            }
        });
        const reportError = (error) => {
            for (const tracker of state.trackers) tracker.onError?.(error);
        };
        child.on("error", reportError);
        child.stdin.on("error", reportError);
        child.once("close", (code, signal) => this._finalizeSession(state, code, signal));

        for (const tracker of state.trackers) tracker.onWillStartSession?.();
        this._onDidStart.fire(sessionObj);

        if (this._rpc) {
            this._rpc.notify("debug.sessionStarted", {
                sessionId,
                type: sessionObj.type,
                name: sessionObj.name,
                configuration: resolvedConfig
            });
        }
        return true;
    }

    async stopDebugging(session) {
        const target = session
            ? this._sessions.get(session.id)
            : this._activeSession && this._sessions.get(this._activeSession.id);
        if (!target) return false;
        return this._stopState(target);
    }

    async stopById(sessionId) {
        const target = this._sessions.get(sessionId);
        if (!target) return { stopped: false };
        await this._stopState(target);
        return { stopped: true };
    }

    async sendDapMessage(sessionId, message) {
        const state = this._sessions.get(sessionId);
        if (!state || state.terminated) return { ok: false, error: "Debug session not found" };
        if (!message || typeof message !== "object") return { ok: false, error: "Invalid DAP message" };

        const outbound = { ...message };
        if (outbound.type === "request" && typeof outbound.seq === "number") {
            const adapterSeq = state.nextAdapterSeq++;
            state.externalSeqMap.set(adapterSeq, outbound.seq);
            outbound.seq = adapterSeq;
        }
        try {
            await this._writeToAdapter(state, outbound);
            return { ok: true };
        } catch (error) {
            if (outbound.type === "request") state.externalSeqMap.delete(outbound.seq);
            return { ok: false, error: error.message };
        }
    }

    _stopState(state) {
        if (!state.stopPromise) state.stopPromise = this._disconnect(state);
        return state.stopPromise;
    }

    async _disconnect(state) {
        if (state.terminated) return true;
        try {
            if (state.child.exitCode === null && state.child.signalCode === null) {
                const seq = state.internalSeqBase++;
                this._writeToAdapter(state, {
                    seq,
                    type: "request",
                    command: "disconnect",
                    arguments: { terminateDebuggee: true }
                }).catch(() => {});
            }
        } catch {
            /* ignore write failures during shutdown */
        }

        await new Promise((resolve) => {
            if (state.terminated) return resolve();
            const timer = setTimeout(() => {
                if (state.child.exitCode === null && state.child.signalCode === null) {
                    try {
                        state.child.kill();
                    } catch {
                        /* already exited */
                    }
                }
                resolve();
            }, this._disconnectTimeoutMs);
            if (typeof timer.unref === "function") timer.unref();
            state.child.once("close", () => {
                clearTimeout(timer);
                resolve();
            });
        });
        return true;
    }

    _sendInternalRequest(sessionId, command, args) {
        const state = this._sessions.get(sessionId);
        if (!state || state.terminated) {
            return Promise.reject(new Error(`Debug session not active: ${sessionId}`));
        }
        const seq = state.internalSeqBase++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (!state.pendingInternal.delete(seq)) return;
                reject(new Error(`DAP request timed out: ${command}`));
            }, 30000);
            if (typeof timer.unref === "function") timer.unref();
            state.pendingInternal.set(seq, { resolve, reject, timer });
            this._writeToAdapter(state, {
                seq,
                type: "request",
                command,
                ...(args !== undefined ? { arguments: args } : {})
            }).catch((error) => {
                if (!state.pendingInternal.delete(seq)) return;
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    async _writeToAdapter(state, message) {
        const input = state.child.stdin;
        if (!input || input.destroyed || input.writableEnded || input.writable === false) {
            throw new Error("Debug adapter input is closed");
        }
        for (const tracker of state.trackers) {
            try {
                tracker.onWillReceiveMessage?.(message);
            } catch {
                /* keep adapter stream alive */
            }
        }
        return new Promise((resolve, reject) => {
            input.write(encodeDapFrame(message), (error) => (error ? reject(error) : resolve()));
        });
    }

    _handleAdapterMessage(state, message) {
        for (const tracker of state.trackers) {
            try {
                tracker.onDidSendMessage?.(message);
            } catch {
                /* keep adapter stream alive */
            }
        }

        if (message.type === "response" && typeof message.request_seq === "number") {
            const pending = state.pendingInternal.get(message.request_seq);
            if (pending) {
                state.pendingInternal.delete(message.request_seq);
                clearTimeout(pending.timer);
                if (message.success === false) {
                    pending.reject(new Error(message.message || `DAP command failed: ${message.command}`));
                } else {
                    pending.resolve(message.body);
                }
                return;
            }
            const originalSeq = state.externalSeqMap.get(message.request_seq);
            if (originalSeq !== undefined) {
                state.externalSeqMap.delete(message.request_seq);
                if (this._rpc) {
                    this._rpc.notify("debug.dapMessage", {
                        sessionId: state.id,
                        message: { ...message, request_seq: originalSeq }
                    });
                }
                return;
            }
        }

        if (this._rpc) {
            this._rpc.notify("debug.dapMessage", { sessionId: state.id, message });
        }
    }

    _finalizeSession(state, code, signal) {
        if (state.terminated) return;
        state.terminated = true;
        this._sessions.delete(state.id);
        if (this._activeSession?.id === state.id) {
            const next = [...this._sessions.values()][0];
            this._activeSession = next ? next.session : undefined;
        }
        for (const [seq, pending] of state.pendingInternal.entries()) {
            state.pendingInternal.delete(seq);
            clearTimeout(pending.timer);
            pending.reject(new Error("Debug adapter exited"));
        }
        state.externalSeqMap.clear();
        for (const tracker of state.trackers) {
            try {
                tracker.onExit?.(code, signal);
            } catch {
                /* ignore tracker exit error */
            }
        }
        this._onDidTerminate.fire(state.session);
        if (this._rpc) {
            this._rpc.notify("debug.sessionTerminated", {
                sessionId: state.id,
                code,
                signal
            });
        }
    }

    async dispose() {
        for (const state of [...this._sessions.values()]) {
            await this._stopState(state);
        }
        this._onDidStart.dispose();
        this._onDidTerminate.dispose();
        this._onDidChangeBreakpoints.dispose();
    }
}

module.exports = { DebugBridge, DapFrameParser, encodeDapFrame };
