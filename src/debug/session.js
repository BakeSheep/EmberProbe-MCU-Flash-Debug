"use strict";

const path = require("path");
const fs = require("fs");
const { performance } = require("perf_hooks");
const { AsyncLocalStorage } = require("async_hooks");
const {
    DebugSession,
    InitializedEvent,
    StoppedEvent,
    ContinuedEvent,
    TerminatedEvent,
    OutputEvent,
    ThreadEvent,
    Event
} = require("@vscode/debugadapter");
const { MiClient, quote } = require("./mi");
const { DEBUG_TCP_REMOTE_TIMEOUT_S, debugMiTimeoutMs } = require("./timeouts");
const { DebugVariables } = require("./variables");
const { DebugDataBreakpointGroups } = require("./dataBreakpointGroups");
const { debugError, adapterLanguage, localizeError } = require("./errors");
const { SymbolDirectory } = require("./symbolDirectory");
const { FreeRtosSnapshot } = require("../services/freeRtosSnapshot");
const { safePath } = require("./stl");
const {
    interruptWithFallback,
    probeAttachResumeOnStop,
    closeManaged,
    listAdapterBreakpoints,
    withHoverNoCall,
    indexedHover,
    resolveEmptyEvaluation,
    applyBreakpoints,
    sessionCapability
} = require("./sessionHelpers");
const { normalizeDebugImages, DebugImages } = require("../services/debugImages");
const { normalizeDebugServerOptions, normalizeStartupTrace } = require("../services/debugConfiguration");
const { initializePrettyPrinting } = require("../services/prettyPrinting");
const { normalizeExternalTarget } = require("../services/externalDebugService");
const { RuntimeVerifier } = require("./runtimeVerifier");
const { inspectElf } = require("../elfFile");

// GDB reports a single thread as a bare tuple rather than a one-element list, so -thread-info can
// yield either shape depending on the build and the number of tasks.
function threadList(result) {
    const threads = result?.threads;
    return Array.isArray(threads) ? threads : threads ? [threads] : [];
}

function hasBreakpointAddress(location) {
    return /^0x[\da-f]+$/i.test(location?.addr || "");
}

async function fileStamp(file) {
    try {
        const stat = await fs.promises.stat(file);
        return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null;
    } catch {
        return null;
    }
}

// The MI command sequence follows Cortex-Debug's GDB/MI backend. This adapter
// owns only GDB; the extension owns the OpenOCD server and probe lease.
class EmberDebugSession extends DebugSession {
    constructor(options = {}) {
        super();
        this.mode = options.mode;
        this.initialCapabilities = options.capabilities || null;
        this.runtimeVerifier = null;
        this.clock = options.clock || require("../samplingClock").SYSTEM_CLOCK;
        this.mi = options.mi || new MiClient();
        this.miFailure = null;
        this.running = false;
        this.executionEpoch = 0;
        this.ready = false;
        this.ended = false;
        this.managedCleanup = false;
        this.config = {};
        // Launch sets the sidebar's language; emberprobe.setLanguage follows a later switch.
        this.lang = adapterLanguage();
        this.silentVariableOutput = 0;
        this.consoleLogs = null;
        this.thread = 1;
        this.threads = new Set();
        this.threadNames = new Map();
        this.rtosAware = false;
        this.handles = new Map();
        this.nextHandle = 1;
        this.variablesByName = new Map();
        this.varObjects = new Set();
        this.pendingVarCleanup = [];
        this.varCleanupScheduled = false;
        this.varCleanupRunning = false;
        this.varCleanupWaitingForStop = false;
        this.controlPending = false;
        this.hoverEvaluations = new Map();
        this.variableStore = new DebugVariables(this);
        this.symbolDirectory = new SymbolDirectory(this);
        this.debugImages = new DebugImages(this);
        this.clientCapabilities = {};
        this.breakpoints = new Map();
        this.nextBreakpoint = 1;
        this.dataBreakpoints = new DebugDataBreakpointGroups(this);
        this.entryBreakpoint = null;
        this.breakpointSyncPending = false;
        this.breakpointSyncScheduled = false;
        this.queue = Promise.resolve();
        this.requests = [];
        this.pendingRequests = new Set();
        this.activeRequest = null;
        this.requestLoop = false;
        this.requestContext = new AsyncLocalStorage();
        const command = this.mi.command.bind(this.mi);
        this.mi.command = (...args) => {
            const cleanup =
                args[0] === "-gdb-exit" ||
                (this.disconnecting && (args[0] === "-target-disconnect" || this.managedCleanup));
            if (!cleanup) this.checkRequest();
            const task = this.requestContext.getStore();
            if (task) task.miCount++;
            return command(...args);
        };
        this.internalStop = null;
        this.stopWaiters = new Set();
        this.mi.on("output", (text, kind) => {
            if (this.silentVariableOutput) return;
            if (this.consoleLogs !== null && kind === "&") {
                this.consoleLogs += text;
                // Keep only a bounded diagnostic tail while normal console/target output streams live.
                if (this.consoleLogs.length > 65536) {
                    this.sendEvent(new OutputEvent(this.consoleLogs.slice(0, -65536), "console"));
                    this.consoleLogs = this.consoleLogs.slice(-65536);
                }
            } else this.sendEvent(new OutputEvent(text, "console"));
        });
        this.mi.on("record", (record) => this.onRecord(record));
        this.mi.on("closed", (error) => {
            for (const waiter of this.stopWaiters) waiter.reject(error);
            this.stopWaiters.clear();
            if (this.disconnecting) return;
            // end() cancels even non-read requests. Preserve the transport error
            // for the active request and the rest of the DAP queue.
            this.miFailure = { error, reported: false };
            if (!this.ended) this.sendEvent(new OutputEvent(`${error.message}\n`, "stderr"));
            if (this.config.servertype === "external") {
                void this.close()
                    .catch(() => {})
                    .finally(() => this.shutdown());
                return;
            }
            this.end();
            this.shutdown();
        });
    }
    shutdown() {
        if (this.shuttingDown) return;
        this.shuttingDown = true;
        this.pendingVarCleanup.length = 0;
        const closing = this.config.servertype === "external" ? this.closeExternal() : this.mi.stop();
        void closing.catch(() => {}).finally(() => super.shutdown());
    }
    get threadAware() {
        return this.rtosAware || this.config.servertype === "external";
    }
    closeExternal() {
        if (this.externalClosing) return this.externalClosing;
        this.beginDisconnect();
        this.externalClosing = (async () => {
            try {
                if (!this.mi.closed && this.mi.process) await this.mi.command("-target-disconnect", 2000);
            } catch {
                // Still terminate our GDB, never the external server or its target.
            }
            await this.mi.stop();
            const confirmed = await this.mi.waitForExit();
            if (!confirmed)
                throw debugError(
                    "localGdbExitUnconfirmed",
                    "Local GDB exit could not be confirmed; external probe hold retained"
                );
            this.sendEvent(new Event("emberprobe.externalGdbProcess", { exited: true }));
        })().catch((error) => {
            this.externalClosing = null;
            throw error;
        });
        return this.externalClosing;
    }
    dispatchRequest(request) {
        const read =
            [
                "threads",
                "stackTrace",
                "scopes",
                "variables",
                "readMemory",
                "dataBreakpointInfo",
                "emberprobe.rtosSnapshot"
            ].includes(request.command) ||
            (request.command === "evaluate" && ["hover", "watch"].includes(request.arguments?.context));
        const control = ["continue", "next", "stepIn", "stepOut", "restart"].includes(request.command);
        const terminating = ["disconnect", "terminate"].includes(request.command);
        const task = {
            read,
            terminating,
            metadata: request.command === "initialize",
            cancelled: !terminating && request.command !== "initialize" && !!(this.disconnecting || this.ended),
            execute: null,
            miCount: 0
        };
        this.pendingRequests.add(task);
        const queuedAt = performance.now();
        const response = {
            seq: 0,
            type: "response",
            request_seq: request.seq,
            command: request.command,
            success: true
        };
        const execute = () =>
            this.requestContext.run(task, async () => {
                const startedAt = performance.now();
                const epoch = this.executionEpoch;
                try {
                    if (read && request.command !== "threads" && this.running) task.cancelled = true;
                    if (task.cancelled)
                        throw new Error("Debug read cancelled by execution control; refresh after stopping");
                    const body = await this.handle(request.command, request.arguments || {});
                    if (task.cancelled)
                        throw new Error("Debug read cancelled by execution control; refresh after stopping");
                    response.body = body;
                    this.sendResponse(response);
                    if (["disconnect", "terminate"].includes(request.command)) {
                        this.end();
                        this.shutdown();
                    }
                    if (request.command === "launch" || request.command === "attach")
                        this.sendEvent(new InitializedEvent());
                } catch (error) {
                    const stale = task.cancelled || (read && epoch !== this.executionEpoch);
                    const failure = task.cancelled && this.miFailure;
                    this.sendErrorResponse(response, {
                        id: 1,
                        format: localizeError(failure ? failure.error : error, this.lang),
                        showUser: failure ? !failure.reported : !stale
                    });
                    if (failure) failure.reported = true;
                    if (!this.disconnecting && ["launch", "attach", "configurationDone"].includes(request.command))
                        await this.close();
                } finally {
                    this.pendingRequests.delete(task);
                    if (this.config.performanceTrace) {
                        const timing = {
                            command: request.command,
                            queueMs: Math.round(startedAt - queuedAt),
                            durationMs: Math.round(performance.now() - startedAt),
                            miCommands: task.miCount,
                            cancelled: task.cancelled
                        };
                        this.sendEvent(
                            new OutputEvent(`[EmberProbe performance] ${JSON.stringify(timing)}\n`, "console")
                        );
                    }
                }
            });
        // Interrupt does not touch frame context and must not wait for an unrelated read.
        if (terminating || (request.command === "pause" && this.running)) {
            if (terminating) this.beginDisconnect();
            const urgent = execute();
            this.queue = Promise.all([this.queue, urgent]).then(() => {});
            return;
        }
        task.execute = execute;
        if (control) {
            let index = this.requests.length;
            while (index > 0 && this.requests[index - 1].read) index--;
            for (let i = index; i < this.requests.length; i++) this.requests[i].cancelled = true;
            this.requests.splice(index, 0, task);
            if (index === 0 && this.activeRequest?.read) this.activeRequest.cancelled = true;
        } else this.requests.push(task);
        if (!this.requestLoop) {
            this.requestLoop = true;
            const loop = Promise.resolve().then(() => this.drainRequests());
            this.queue = Promise.all([this.queue, loop]).then(() => {});
        }
    }
    checkRequest() {
        if (this.disconnecting || this.ended) throw debugError("sessionEnded", "Debug session ended");
        const store = this.requestContext.getStore();
        if (store ? store.cancelled : this.activeRequest?.cancelled)
            throw new Error("Debug read cancelled by execution control; refresh after stopping");
    }
    beginDisconnect() {
        if (!this.disconnecting) {
            this.disconnecting = true;
            this.executionEpoch++;
            this.pendingVarCleanup.length = 0;
            this.hoverEvaluations.clear();
            this.variableStore.reset();
            this.handles.clear();
            this.disconnectWatchpointNumbers = [];
            for (const store of [this.dataBreakpoints?.native, this.dataBreakpoints?.sidebar]) {
                if (!store?.owned) continue;
                for (const number of store.owned.keys()) this.disconnectWatchpointNumbers.push(number);
            }
            this.dataBreakpoints.clear();
        }
        // Capabilities are local metadata. Even a pipelined initialize/disconnect handshake
        // must receive its initialize response; target operations are cancelled immediately.
        for (const task of this.pendingRequests) if (!task.terminating && !task.metadata) task.cancelled = true;
    }
    async drainRequests() {
        try {
            while (this.requests.length) {
                this.activeRequest = this.requests.shift();
                await this.activeRequest.execute();
                this.activeRequest = null;
            }
        } finally {
            this.activeRequest = null;
            this.requestLoop = false;
            this.scheduleVariableCleanup([]);
        }
    }
    end() {
        if (this.ended) return;
        this.beginDisconnect();
        this.ended = true;
        this.pendingVarCleanup.length = 0;
        this.hoverEvaluations.clear();
        this.variableStore.reset();
        this.handles.clear();
        this.threadNames.clear();
        this.sendEvent(new TerminatedEvent());
    }
    async close() {
        this.beginDisconnect();
        if (this.config.servertype === "external") {
            try {
                await this.closeExternal();
            } finally {
                this.end();
            }
            return;
        }
        this.end();
        await this.mi.stop();
    }
    onRecord(record) {
        if (this.ended) return;
        if (this.disconnecting) {
            if (this.managedCleanup && record.kind === "*" && record.class === "stopped") {
                this.running = false;
                for (const waiter of this.stopWaiters) waiter.resolve();
                this.stopWaiters.clear();
            }
            return;
        }
        if (record.kind === "=") {
            this.onBreakpointRecord(record);
            return this.onAsyncThreadRecord(record);
        }
        if (record.kind !== "*") return;
        if (record.class === "running") {
            this.fallbackStop = false;
            this.executionEpoch++;
            this.runtimeVerifier?.invalidate();
            this.dataBreakpoints.clearExecutionErrors?.();
            this.running = true;
            this.selectedFrame = undefined;
            this.hoverEvaluations.clear();
            const names = [...this.varObjects];
            this.varObjects.clear();
            this.scheduleVariableCleanup(names);
            this.variableStore.reset();
            this.handles.clear();
            this.variablesByName.clear();
            if (this.ready) this.sendEvent(new ContinuedEvent(this.stopThreadId(), true));
        }
        if (record.class !== "stopped") return;
        if (
            this.fallbackStop &&
            !this.running &&
            record.data.reason === "signal-received" &&
            ["SIGINT", "SIGTRAP"].includes(record.data["signal-name"])
        ) {
            this.fallbackStop = false;
            return;
        }
        this.fallbackStop = false;
        this.executionEpoch++;
        this.running = false;
        if (this.varCleanupWaitingForStop) {
            this.varCleanupWaitingForStop = false;
            this.scheduleVariableCleanup([]);
        }
        this.hoverEvaluations.clear();
        const stopped = this.confirmThread(record.data["thread-id"]);
        if (stopped) this.thread = stopped;
        const reason = record.data.reason || "pause";
        if (this.entryBreakpoint && record.data.bkptno === this.entryBreakpoint) {
            this.entryBreakpoint = null;
            if (this.config.performanceTrace && this.launchStartedAt !== undefined) {
                const timing = {
                    event: "entryStop",
                    sinceLaunchMs: Math.round(performance.now() - this.launchStartedAt),
                    // Wall clock, because the extension stamped the start in another process.
                    ...(this.launchStartup ? { sinceStartMs: Date.now() - this.launchStartup.startedAt } : {})
                };
                this.sendEvent(new OutputEvent(`[EmberProbe performance] ${JSON.stringify(timing)}\n`, "console"));
            }
            // Restarts re-arm the entry breakpoint; only the first stop measures launch.
            this.launchStartedAt = undefined;
            this.launchStartup = undefined;
        }
        if (reason.startsWith("exited")) {
            this.end();
            return;
        }
        this.scheduleBreakpointSync();
        this.dataBreakpoints.clearExecutionErrors?.();
        const internal =
            this.internalStop &&
            reason === "signal-received" &&
            ["SIGINT", "SIGTRAP"].includes(record.data["signal-name"]);
        if (this.internalStop) this.internalStop.interrupted = !!internal;
        for (const waiter of this.stopWaiters) waiter.resolve(record);
        this.stopWaiters.clear();
        if (this.ready && !internal) {
            const dapReason =
                reason === "breakpoint-hit"
                    ? "breakpoint"
                    : ["end-stepping-range", "function-finished"].includes(reason)
                      ? "step"
                      : "pause";
            const dataStop = this.dataBreakpoints.stop(record.data);
            const event = new StoppedEvent(dataStop?.reason || dapReason, this.stopThreadId());
            Object.assign(event.body, { allThreadsStopped: true }, dataStop);
            this.reportStop(event);
        }
    }
    reportStop(event) {
        this.sendEvent(event);
        if (this.runtimeVerifier && !this.disconnecting && !this.ended) {
            const verifyTask = { read: true, background: true, cancelled: false, execute: null };
            verifyTask.execute = () =>
                this.requestContext.run(verifyTask, async () => {
                    if (verifyTask.cancelled || this.running || this.disconnecting || this.ended) return;
                    try {
                        await this.runtimeVerifier.verify();
                    } catch (error) {
                        if (!verifyTask.cancelled) console.error(error);
                    }
                });
            this.requests.push(verifyTask);
            if (!this.requestLoop) {
                this.requestLoop = true;
                const loop = Promise.resolve().then(() => this.drainRequests());
                this.queue = Promise.all([this.queue, loop]).then(() => {});
            }
        }
    }
    updateBreakpoint(item, bkpt, notify = true) {
        const dap = { ...item.dap };
        const multiple = bkpt.addr === "<MULTIPLE>";
        if (Array.isArray(bkpt.locations)) item.locations = bkpt.locations;
        else if (bkpt.addr !== undefined) item.locations = [];
        const location = multiple ? item.locations.find(hasBreakpointAddress) || bkpt : bkpt;
        if (bkpt.addr !== undefined) {
            dap.verified = multiple ? hasBreakpointAddress(location) : bkpt.addr !== "<PENDING>";
            if (hasBreakpointAddress(location)) dap.instructionReference = location.addr;
            else delete dap.instructionReference;
        }
        const line = Number(location.line || bkpt.line);
        if (line > 0) dap.line = line;
        const source = location.fullname || location.file || bkpt.fullname || bkpt.file;
        if (source) {
            const file = this.mapSource(source);
            dap.source = { name: path.basename(file), path: file };
        }
        if (bkpt.enabled !== undefined) item.enabled = bkpt.enabled;
        const messages = [];
        if (!dap.verified)
            messages.push(
                multiple ? "Breakpoint has multiple locations but none resolved" : "Breakpoint has not resolved"
            );
        if (item.enabled === "n")
            messages.push("GDB breakpoint is disabled; the VS Code checkbox is unchanged. Use info breakpoints");
        if (messages.length) dap.message = messages.join(". ");
        else delete dap.message;
        if (JSON.stringify(dap) !== JSON.stringify(item.dap)) {
            item.dap = dap;
            if (notify) this.sendEvent(new Event("breakpoint", { reason: "changed", breakpoint: dap }));
        }
    }
    removeBreakpoint(group, identity, item) {
        group.delete(identity);
        this.sendEvent(new Event("breakpoint", { reason: "removed", breakpoint: { ...item.dap, verified: false } }));
    }
    onBreakpointRecord(record) {
        this.dataBreakpoints.onRecord(record);
        if (!["breakpoint-modified", "breakpoint-deleted"].includes(record.class)) return;
        const number = String(record.data.bkpt?.number ?? record.data.id);
        if (record.class === "breakpoint-deleted" && number === this.entryBreakpoint) this.entryBreakpoint = null;
        for (const group of this.breakpoints.values()) {
            for (const [identity, item] of group) {
                if (String(item.number) !== number) continue;
                if (record.class === "breakpoint-deleted") this.removeBreakpoint(group, identity, item);
                else this.updateBreakpoint(item, record.data.bkpt);
            }
        }
    }
    scheduleBreakpointSync() {
        if ((!this.breakpoints.size && !this.dataBreakpoints.size) || this.ended) return;
        this.breakpointSyncPending = true;
        if (this.breakpointSyncScheduled) return;
        this.breakpointSyncScheduled = true;
        // Join the DAP queue: a stop can arrive inside an outstanding console command.
        setImmediate(() => {
            this.breakpointSyncScheduled = false;
            if (this.ended || this.disconnecting) return;
            const task = {
                read: true,
                miCount: 0,
                execute: () => this.requestContext.run(task, () => this.reconcileBreakpoints())
            };
            this.requests.push(task);
            if (!this.requestLoop) {
                this.requestLoop = true;
                const loop = Promise.resolve().then(() => this.drainRequests());
                this.queue = Promise.all([this.queue, loop]).then(() => {});
            }
        });
    }
    async reconcileBreakpoints() {
        if (!this.breakpointSyncPending || this.running || !this.ready || this.ended || this.disconnecting) return;
        const epoch = this.executionEpoch;
        try {
            const result = await this.mi.command("-break-list");
            if (this.running || epoch !== this.executionEpoch) return;
            const body = result.BreakpointTable?.body;
            if (!Array.isArray(body)) return;
            const listed = new Map(
                body.map((entry) => {
                    const bkpt = entry.bkpt || entry;
                    return [String(bkpt.number), bkpt];
                })
            );
            for (const group of this.breakpoints.values()) {
                for (const [identity, item] of group) {
                    const bkpt = listed.get(String(item.number));
                    if (bkpt) this.updateBreakpoint(item, bkpt);
                    else this.removeBreakpoint(group, identity, item);
                }
            }
            this.dataBreakpoints.reconcile(listed);
            this.breakpointSyncPending = false;
        } catch {
            // Running targets can reject -break-list. Retry only after the next stop or console command.
        }
    }
    // GDB reports RTOS task lifecycle here. =thread-selected is deliberately ignored: it changes
    // when the user browses another task in the call stack, which is not a stop notification.
    onAsyncThreadRecord(record) {
        if (record.class === "thread-selected") this.selectedFrame = undefined;
        if (!this.threadAware) return;
        const id = Number(record.data.id);
        if (!Number.isInteger(id) || id < 1) return;
        if (record.class === "thread-created") {
            if (this.threads.has(id)) return;
            this.threads.add(id);
            if (this.ready) this.sendEvent(new ThreadEvent("started", id));
        } else if (record.class === "thread-exited") this.forgetThread(id);
    }
    confirmThread(id) {
        const thread = Number(id);
        if (!Number.isInteger(thread) || thread < 1) return null;
        this.threads.add(thread);
        return thread;
    }
    forgetThread(id) {
        if (!this.threads.delete(id)) return;
        this.threadNames.delete(id);
        this.hoverEvaluations.clear();
        this.variableStore.invalidateThread(id);
        if (this.selectedFrame?.thread === id) this.selectedFrame = undefined;
        // Dropping the stopped task is what stops a later command from reusing the task GDB last
        // selected while the user was browsing stacks.
        if (this.thread === id) this.thread = null;
        if (this.ready) this.sendEvent(new ThreadEvent("exited", id));
    }
    // GDB is the only source of truth, so every list query reconciles the confirmed set.
    recalibrate(ids) {
        const seen = new Set();
        for (const id of ids) {
            const confirmed = this.confirmThread(id);
            if (confirmed) seen.add(confirmed);
        }
        for (const id of [...this.threads]) if (!seen.has(id)) this.forgetThread(id);
        return seen;
    }
    rememberThreads(threads) {
        for (const thread of threads) {
            const id = Number(thread.id);
            if (!Number.isInteger(id) || id < 1) continue;
            const name = thread.name || thread["target-id"];
            if (name) this.threadNames.set(id, name);
        }
    }
    cachedThreads() {
        return [...this.threads]
            .sort((left, right) => left - right)
            .map((id) => ({ id, name: this.threadNames.get(id) || `Thread ${id}` }));
    }
    async syncThreads() {
        const threads = threadList(await this.mi.command("-thread-info"));
        const ids = this.recalibrate(threads.map((thread) => thread.id));
        this.rememberThreads(threads);
        return ids;
    }
    async seedThreads() {
        const result = await this.mi.command("-thread-info");
        const threads = threadList(result);
        const ids = this.recalibrate(threads.map((thread) => thread.id));
        this.rememberThreads(threads);
        const current = Number(result["current-thread-id"]);
        this.thread = ids.has(current) ? current : ([...ids].sort((left, right) => left - right)[0] ?? null);
    }
    // A stopped event may name no thread, but it must never name one GDB has not confirmed.
    stopThreadId() {
        return this.threads.has(this.thread) ? this.thread : undefined;
    }
    // Returns the task to pin, or null to keep the unpinned command form used without an RTOS.
    async ensureThread(requested) {
        if (!this.threadAware) return null;
        const thread = Number(requested);
        if (!Number.isInteger(thread) || thread < 1)
            throw Object.assign(new Error(`A positive integer thread ID is required, got: ${requested}`), {
                code: "DEBUG_THREAD_INVALID"
            });
        // The task may have been created after the client last refreshed its list.
        if (!this.threads.has(thread)) await this.syncThreads();
        if (!this.threads.has(thread))
            throw Object.assign(new Error(`RTOS task ${thread} no longer exists; refresh the call stack and retry`), {
                code: "DEBUG_TASK_EXITED"
            });
        return thread;
    }
    handleFor(value) {
        const id = this.nextHandle++;
        this.handles.set(id, value);
        value.ref ||= id;
        return id;
    }
    paused() {
        this.checkRequest();
        if (this.running || !this.ready) throw debugError("targetMustBePaused", "Target must be paused");
    }
    reference(id, kind) {
        this.paused();
        const value = this.handles.get(id);
        if (!value || (kind && value.kind !== kind))
            throw debugError("staleReference", "Stale or invalid debug reference");
        return value;
    }
    interrupt() {
        return interruptWithFallback(this);
    }
    async selectFrame(id) {
        const frame = this.reference(id, "frame");
        const generation = this.variableStore.snapshot(frame);
        await this.ensureThread(frame.thread);
        this.variableStore.check(generation);
        const sameFrame = this.selectedFrame?.thread === frame.thread && this.selectedFrame?.level === frame.level;
        if (!sameFrame) {
            await this.mi.command(`-thread-select ${frame.thread}`);
            this.variableStore.check(generation);
            await this.mi.command(`-stack-select-frame ${frame.level}`);
            this.variableStore.check(generation);
        }
        this.selectedFrame = frame;
        return frame;
    }
    scheduleVariableCleanup(names) {
        if (this.ended) return;
        this.pendingVarCleanup.push(...names);
        if (!this.pendingVarCleanup.length) return;
        if (this.varCleanupScheduled || this.varCleanupRunning) return;
        this.varCleanupScheduled = true;
        setImmediate(() => {
            this.varCleanupScheduled = false;
            void this.drainVariableCleanup();
        });
    }
    async drainVariableCleanup() {
        if (this.varCleanupRunning || this.ended) return;
        if (this.running || this.controlPending || this.requestLoop) {
            this.varCleanupWaitingForStop = true;
            return;
        }
        this.varCleanupRunning = true;
        try {
            while (this.pendingVarCleanup.length && !this.ended) {
                if (this.running || this.controlPending || this.requestLoop) {
                    this.varCleanupWaitingForStop = true;
                    break;
                }
                const name = this.pendingVarCleanup.shift();
                try {
                    await this.mi.command(`-var-delete ${quote(name)}`);
                } catch {
                    /* GDB can invalidate objects itself. */
                }
                await new Promise((resolve) => setImmediate(resolve));
            }
        } finally {
            this.varCleanupRunning = false;
        }
    }
    // keepFrames keeps the stack frame handles VS Code still holds, for changes that cannot move frames.
    async clearVariables({ defer = false, keepFrames = false } = {}) {
        const names = [...this.varObjects];
        this.variableStore.reset();
        this.varObjects.clear();
        if (keepFrames) {
            for (const [id, value] of this.handles) if (value.kind !== "frame") this.handles.delete(id);
        } else {
            this.handles.clear();
            this.selectedFrame = undefined;
        }
        this.variablesByName.clear();
        this.hoverEvaluations.clear();
        if (defer) {
            this.scheduleVariableCleanup(names);
            return;
        }
        for (const name of names) {
            try {
                await this.mi.command(`-var-delete ${quote(name)}`);
            } catch {
                /* GDB can invalidate objects itself. */
            }
        }
    }
    async enter() {
        if (this.entryBreakpoint) {
            try {
                await this.mi.command(`-break-delete ${this.entryBreakpoint}`);
            } catch (error) {
                this.sendEvent(new OutputEvent(`${error.message}\n`, "console"));
            }
            this.entryBreakpoint = null;
        }
        const entry = this.config.runToEntryPoint;
        if (entry) {
            const bpType = this.config.entryBreakpointType || "auto";
            const useHardware =
                bpType === "hardware" ||
                (bpType === "auto" && (this.config.loadFiles?.length === 0 || this.config.postDownloadReset === false));
            try {
                let result;
                if (useHardware) {
                    try {
                        result = await this.mi.command(`-break-insert -t -h ${quote(entry)}`);
                    } catch (hwError) {
                        if (bpType === "hardware") throw hwError;
                        result = await this.mi.command(`-break-insert -t ${quote(entry)}`);
                    }
                } else {
                    result = await this.mi.command(`-break-insert -t ${quote(entry)}`);
                }
                this.entryBreakpoint = result.bkpt.number;
            } catch (error) {
                this.sendEvent(new OutputEvent(`Cannot stop at ${entry}: ${error.message}\n`, "stderr"));
                this.reportStop(new StoppedEvent("entry", this.stopThreadId()));
                return;
            }
            // Deliberately unpinned: run-to-entry must resume the whole system, not one task.
            await this.execute("-exec-continue");
        } else this.reportStop(new StoppedEvent("entry", this.stopThreadId()));
    }
    async launch(args, attach) {
        if (args.__emberprobeLanguage) this.lang = adapterLanguage(args.__emberprobeLanguage);
        if (this.ready || this.ended) throw debugError("alreadyStarted", "Debug session has already started or ended");
        if (args.servertype === "external") this.config = { servertype: "external" };
        if (!args.executable || !fs.statSync(args.executable, { throwIfNoEntry: false })?.isFile())
            throw debugError("elfRequired", "A valid ELF executable is required");
        const external = args.servertype === "external";
        const native = !external && args.__emberprobeNativeDebug === true;
        if (external) {
            normalizeExternalTarget(args.gdbTarget);
            if (!attach || !["remote", "extended-remote"].includes(args.__emberprobeExternalMode))
                throw debugError("invalidExternalAttach", "Invalid external GDB attach connection");
        }
        if (!args.gdbPath || (!external && !/^127\.0\.0\.1:\d+$/.test(args.gdbTarget || "")))
            throw debugError("missingGdbConnection", "Missing managed GDB connection");
        let images;
        try {
            images = normalizeDebugImages(args, args.cwd || path.dirname(args.executable));
        } catch (error) {
            // The detail names the launch.json field, so it stays as written.
            throw debugError("invalidImages", error.message, { detail: error.message });
        }
        this.config = {
            ...args,
            ...normalizeDebugServerOptions({ ...args, request: attach ? "attach" : "launch" }, true),
            ...images,
            runToEntryPoint: args.runToEntryPoint ?? "main",
            attach
        };
        this.symbolDirectory.reset();
        this.mi.timeoutMs = debugMiTimeoutMs(this.config);
        if (this.config.serverGroup || external)
            this.sendEvent(new Event("capabilities", { capabilities: { supportsRestartRequest: false } }));
        if (!sessionCapability(this, "dataBreakpoints", true) && this.initialCapabilities?.dataBreakpoints !== false)
            this.sendEvent(new Event("capabilities", { capabilities: { supportsDataBreakpoints: false } }));
        const rtos = typeof args.rtos === "string" ? args.rtos.trim() : "";
        this.config.rtos = rtos;
        this.rtosAware = rtos !== "" && rtos !== "none";
        const trace = this.config.performanceTrace ? this.launchTrace() : null;
        this.mi.start(args.gdbPath, args.cwd || path.dirname(args.executable));
        if (external) this.sendEvent(new Event("emberprobe.externalGdbProcess", { pid: this.mi.process?.pid }));
        // GDB answers its first command only after it has started, so this phase holds the process start-up.
        await this.mi.command("-gdb-set mi-async on");
        trace?.phase("gdbStart");
        if (external) await this.mi.command("-gdb-set non-stop off");
        await this.mi.command("-gdb-set pagination off");
        await this.mi.command("-gdb-set confirm off");
        await initializePrettyPrinting(this.mi, this.config, (message) => this.variableDiagnostic(message));
        trace?.phase("gdbSetup");
        // Stamped before GDB first reads the executable, so a rebuild before the download is detected.
        const executableStamp =
            !native && !external && !attach && this.config.loadFiles === undefined
                ? await fileStamp(path.resolve(this.config.cwd || "", this.config.executable))
                : null;
        if (native && (await inspectElf(args.executable)).sha256 !== args.__emberprobeNativeElfSha256)
            throw Object.assign(new Error("The ELF changed after native debug preparation"), {
                i18nKey: "backend.debugElfMismatch"
            });
        if (args.__emberprobeRuntimeCheck && args.__emberprobeManagedToken && !external && !this.config.serverGroup) {
            this.runtimeVerifier = new RuntimeVerifier(this);
            await this.runtimeVerifier.prepare(
                path.resolve(this.config.cwd || "", this.config.executable),
                args.__emberprobeRuntimeCheck.external
            );
        }
        await this.debugImages.symbols();
        trace?.phase("symbols");
        if (this.config.__emberprobeBackendKind === "tcp") {
            await this.mi.command(`-gdb-set remotetimeout ${DEBUG_TCP_REMOTE_TIMEOUT_S}`);
        }
        await this.mi.command(
            `-target-select ${external ? args.__emberprobeExternalMode : native ? "remote" : "extended-remote"} ${args.gdbTarget}`
        );
        trace?.phase("connect");
        await this.debugImages.hooks(attach ? "preAttachCommands" : "preLaunchCommands");
        trace?.phase("preHooks");
        if (native) {
            const threads = threadList(await this.mi.command("-thread-info"));
            if (!threads.length || threads.some((thread) => thread.state !== "stopped"))
                throw debugError("externalNotStopped", "The probe-rs target did not stop");
        } else if (!external && attach) {
            this.resumeOnStop = await probeAttachResumeOnStop(this);
            await this.mi.command(`-interpreter-exec console ${quote("monitor halt")}`);
            trace?.phase("halt");
        } else if (!external) {
            this.resumeOnStop = true;
            await this.mi.command(`-interpreter-exec console ${quote("monitor reset halt")}`);
            trace?.phase("reset");
            const download = await this.debugImages.download(executableStamp);
            trace?.phase("download", download);
            if (this.config.postDownloadReset !== false) {
                // Reload the reset vector after downloading the firmware.
                await this.mi.command(`-interpreter-exec console ${quote("monitor reset halt")}`);
                trace?.phase("postDownloadReset");
            }
            await this.reportFirmware(download, executableStamp);
        }
        await this.debugImages.hooks(attach ? "postAttachCommands" : "postLaunchCommands");
        if ((attach ? this.config.postAttachCommands : this.config.postLaunchCommands)?.length)
            this.mayCallFunctionsDirty = true;
        trace?.phase("postHooks");
        if (external) {
            const threads = threadList(await this.mi.command("-thread-info"));
            if (!threads.length || threads.some((thread) => !["stopped", "running"].includes(thread.state)))
                throw debugError("externalThreadState", "External GDB did not confirm the target's thread state");
            this.running = threads.some((thread) => thread.state === "running");
            if (this.running) {
                await this.interrupt();
                const stopped = threadList(await this.mi.command("-thread-info"));
                if (!stopped.length || stopped.some((thread) => thread.state !== "stopped"))
                    throw debugError("externalNotStopped", "External GDB target did not stop");
            }
        }
        await this.debugImages.verifyRtosPrimary();
        // Only report task ids GDB has actually confirmed. Without an RTOS that is just thread 1,
        // which keeps the single-thread command stream byte-identical to a non-RTOS session.
        if (this.threadAware) await this.seedThreads();
        else this.threads.add(1);
        trace?.phase("threads");
        trace?.finish();
        this.running = false;
        this.ready = true;
        return {};
    }
    // Tells the extension what the target now runs, so its last-flashed-firmware record follows debug launches.
    // The stamp is sent only when the executable kept the same size and mtime across the download.
    async reportFirmware(download, before) {
        if (download.firmware === "none") return;
        if (this.config.loadFiles !== undefined || download.customExecutable) {
            this.sendEvent(new Event("emberprobe.firmwareLoaded", { image: "custom", firmware: download.firmware }));
            return;
        }
        const after = before && (await fileStamp(path.resolve(this.config.cwd || "", this.config.executable)));
        const unchanged = !!after && after.size === before.size && after.mtimeMs === before.mtimeMs;
        this.sendEvent(
            new Event("emberprobe.firmwareLoaded", {
                image: "executable",
                firmware: download.firmware,
                ...(unchanged ? before : {})
            })
        );
    }
    // Phase durations only: no paths, expressions or target data reach the trace.
    launchTrace() {
        const startedAt = performance.now();
        let mark = startedAt;
        const phases = {};
        const details = {};
        const startup = normalizeStartupTrace(this.config.__emberprobeStartupTrace);
        this.launchStartedAt = startedAt;
        this.launchStartup = startup || undefined;
        return {
            phase: (name, detail) => {
                const now = performance.now();
                phases[name] = Math.round(now - mark);
                mark = now;
                if (detail) Object.assign(details, detail);
            },
            finish: () => {
                const timing = {
                    command: this.config.attach ? "attach" : "launch",
                    totalMs: Math.round(performance.now() - startedAt),
                    phases,
                    ...details,
                    // Probe preflight and OpenOCD start-up ran in the extension before this adapter started.
                    ...(startup
                        ? {
                              startupMs: Object.values(startup.phases).reduce((sum, value) => sum + value, 0),
                              startup: startup.phases,
                              ...(startup.gdbWarmup ? { gdbWarmup: startup.gdbWarmup } : {})
                          }
                        : {})
                };
                this.sendEvent(new OutputEvent(`[EmberProbe performance] ${JSON.stringify(timing)}\n`, "console"));
            }
        };
    }
    setBreakpoints(args, functions) {
        return applyBreakpoints(this, args, functions);
    }
    async execute(command) {
        this.checkRequest();
        if (this.dataBreakpoints.unsafe)
            throw debugError("dataBreakpointUnsafe", "Remove the unconfirmed software watchpoint before continuing");
        const epoch = ++this.executionEpoch;
        this.runtimeVerifier?.invalidate();
        const wasRunning = this.running;
        // ^running may arrive before *running. Block stopped reads before the MI write, and
        // never overwrite a fast stop (or a newer running event) when this command settles.
        this.running = true;
        await this.clearVariables({ defer: true });
        try {
            return await this.mi.command(command);
        } catch (error) {
            if (epoch === this.executionEpoch) this.running = wasRunning;
            else if (this.running && !wasRunning) await this.settleAbortedExecution();
            this.dataBreakpoints.executionFailed(error);
            if (/breakpoint|hardware resource/i.test(error.message)) {
                for (const group of this.breakpoints.values())
                    for (const item of group.values()) {
                        item.dap.verified = false;
                        item.dap.message = error.message;
                        this.sendEvent(new Event("breakpoint", { reason: "changed", breakpoint: item.dap }));
                    }
            }
            throw error;
        }
    }
    // Breakpoint updates hide their internal interrupt from the client, which still shows the
    // target running. When the resume fails before GDB runs again, report that hidden stop.
    async resumeAfterInternalStop() {
        const epoch = this.executionEpoch;
        try {
            await this.execute("-exec-continue");
        } catch (error) {
            if (this.executionEpoch <= epoch + 1) this.reportHiddenStop();
            throw error;
        }
    }
    reportHiddenStop() {
        if (!this.running && !this.ended && !this.disconnecting)
            this.onRecord({ kind: "*", class: "stopped", data: { "thread-id": String(this.thread) } });
    }
    // GDB can emit *running, fail to insert breakpoints or watchpoints, and abort the command
    // ("Command aborted.") without a matching *stopped. The client already saw continued, so
    // confirm the real state and report the stop; otherwise pause would wait for a stop forever.
    async settleAbortedExecution() {
        const epoch = this.executionEpoch;
        let info;
        try {
            info = await this.mi.command("-thread-info");
        } catch {
            return;
        }
        if (epoch !== this.executionEpoch || !this.running || this.ended) return;
        const threads = threadList(info);
        if (!threads.length || threads.some((thread) => thread.state !== "stopped")) return;
        this.onRecord({ kind: "*", class: "stopped", data: { "thread-id": info["current-thread-id"] } });
    }
    mapSource(file, reverse = false) {
        const mappings = Object.entries(this.config.sourceFileMap || {}).map(([from, to]) =>
            reverse ? [String(to), from] : [from, String(to)]
        );
        const normalized = String(file).replace(/\\/g, "/");
        mappings.sort((a, b) => b[0].length - a[0].length);
        for (const [from, to] of mappings) {
            const prefix = from.replace(/\\/g, "/").replace(/\/$/, "");
            if (normalized === prefix || normalized.startsWith(prefix + "/"))
                return to.replace(/\\/g, "/") + normalized.slice(prefix.length);
        }
        return reverse || path.isAbsolute(normalized)
            ? normalized
            : path.resolve(this.config.cwd || path.dirname(this.config.executable), normalized);
    }
    remoteSource(file) {
        return this.mapSource(file, true);
    }
    // Runs one command with its console text captured instead of forwarded to the client. A counter
    // rather than a flag, so a nested capture cannot unmask the outer one.
    async captureConsole(run) {
        let output = "";
        const listener = (value) => {
            output += value;
        };
        this.mi.on("output", listener);
        this.silentVariableOutput++;
        try {
            await run();
        } finally {
            this.mi.off("output", listener);
            this.silentVariableOutput--;
        }
        return output;
    }
    variableDiagnostic(message) {
        this.sendEvent(new OutputEvent(message, "console"));
    }
    variable(item, displayName) {
        return this.variableStore.present(this.variableStore.register(item), displayName);
    }
    async createVariable(expression, frame) {
        // Pin the varobj to its task and frame so a later -var-list-children / -var-assign cannot
        // follow GDB's selected thread once the user browses a different task in the call stack.
        const context = this.threadAware && frame ? `--thread ${frame.thread} --frame ${frame.level} ` : "";
        const ownerFrame = frame || this.selectedFrame || { thread: this.thread, level: 0 };
        const generation = this.variableStore.snapshot(ownerFrame);
        const { result: item, failure } = await this.variableStore.printerOperation(
            `-var-create ${context}- * ${quote(expression)}`,
            generation
        );
        this.varObjects.add(item.name);
        this.variableStore.check(generation);
        this.variableStore.root(item, ownerFrame);
        this.variableStore.nodes.get(item.name).expression = expression;
        if (failure) {
            const node = this.variableStore.nodes.get(item.name);
            await this.variableStore.rawFallback(node, failure, generation);
            Object.assign(item, node.item);
        }
        return item;
    }
    invalidateVariables(areas = ["stacks", "variables"]) {
        this.hoverEvaluations.clear();
        if (this.clientCapabilities.supportsInvalidatedEvent) this.sendEvent(new Event("invalidated", { areas }));
    }
    async evaluate(args) {
        if (args.context === "repl") return this.evaluateConsole(args);
        this.paused();
        if (typeof args.expression !== "string" || !args.expression.trim() || args.expression.length > 16384)
            throw debugError("expressionRequired", "Provide a nonempty expression of at most 16384 characters");
        if (args.context === "hover") safePath(args.expression);
        else this.hoverEvaluations.clear();
        const frame = args.frameId
            ? await this.selectFrame(args.frameId)
            : this.selectedFrame ||
              (this.threadAware && Number.isInteger(this.thread) && this.thread >= 1 && this.threads.has(this.thread)
                  ? { thread: this.thread, level: 0 }
                  : undefined);
        const expression = args.expression.trim();
        const hoverKey = args.context === "hover" && frame ? `${frame.thread}:${frame.level}:${expression}` : null;
        if (hoverKey) {
            const cached = this.hoverEvaluations.get(hoverKey);
            if (cached) {
                try {
                    const generation = this.variableStore.snapshot(frame);
                    this.variableStore.check(generation);
                    const result = await this.mi.command(`-var-evaluate-expression ${quote(cached.item.name)}`);
                    this.variableStore.check(generation);
                    cached.item.value = result.value ?? cached.item.value;
                    const { name: _name, value, ...metadata } = this.variable(cached.item);
                    return { result: value, ...metadata };
                } catch {
                    this.hoverEvaluations.delete(hoverKey);
                    this.paused();
                    this.checkRequest();
                }
            }
        }
        if (frame && !args.frameId) {
            const generation = this.variableStore.snapshot(frame);
            await this.ensureThread(frame.thread);
            this.variableStore.check(generation);
            if (this.selectedFrame?.thread !== frame.thread || this.selectedFrame?.level !== frame.level) {
                await this.mi.command(`-thread-select ${frame.thread}`);
                this.variableStore.check(generation);
                await this.mi.command(`-stack-select-frame ${frame.level}`);
                this.variableStore.check(generation);
                this.selectedFrame = frame;
            }
        }
        const runEval = async () => {
            const context = frame ? this.variableStore.stl.context(frame) : undefined;
            if (context && frame) context.frameKey = `${frame.thread}:${frame.level}`;
            let node;
            try {
                const item = await this.createVariable(expression, frame);
                node = this.variableStore.nodes.get(item.name);
                await this.variableStore.stl.prepare(node, context);
                await this.variableStore.metadata(node, context);
                await resolveEmptyEvaluation(this, node, expression);
            } catch (error) {
                if (args.context !== "hover") throw error;
                node = await indexedHover(this, expression, frame, context, error);
            }
            if (hoverKey && node.item.name && !node.stl && !Number(node.item.numchild) && node.item.dynamic !== "1")
                this.hoverEvaluations.set(hoverKey, node);
            const { name: _name, value, ...metadata } = this.variableStore.present(node);
            return { result: value, ...metadata };
        };
        return args.context === "hover" ? withHoverNoCall(this, runEval) : runEval();
    }
    async evaluateConsole(args) {
        this.checkRequest();
        if (!this.ready) throw debugError("notInitialized", "Debugger is not initialized");
        this.mayCallFunctionsDirty = true;
        const command = args.expression;
        if (
            typeof command !== "string" ||
            !command.trim() ||
            command.length > 16384 ||
            /[\r\n\0\u2028\u2029]/.test(command)
        )
            throw debugError(
                "commandRequired",
                "Provide a nonempty single-line GDB command of at most 16384 characters"
            );
        // Resolve the supplied handle while it is valid, then discard all cached context before CLI execution.
        if (args.frameId !== undefined) await this.selectFrame(args.frameId);
        this.executionEpoch++;
        this.runtimeVerifier?.invalidate();
        await this.clearVariables({ defer: true });
        this.invalidateVariables();
        let failure;
        this.consoleLogs = "";
        try {
            await this.mi.command(`-interpreter-exec console ${quote(command)}`);
            return { result: "", variablesReference: 0 };
        } catch (error) {
            failure = error;
            throw error;
        } finally {
            let log = this.consoleLogs;
            this.consoleLogs = null;
            // GDB commonly emits the same diagnostic as both &log and ^error. The failed DAP
            // evaluate displays ^error; retain other log text, including warnings before that error.
            const message = failure?.message?.trimEnd();
            if (message && log.trimEnd().endsWith(message))
                log = log.trimEnd().slice(0, log.trimEnd().length - message.length);
            if (log) this.sendEvent(new OutputEvent(log, "console"));
            this.selectedFrame = undefined;
            if (!this.running && !this.ended && !this.disconnecting) {
                // CLI thread/frame selection is authoritative. Read it without selecting an old cached frame.
                const epoch = this.executionEpoch;
                try {
                    const threads = await this.mi.command("-thread-info");
                    const thread = Number(threads["current-thread-id"]);
                    const result = await this.mi.command("-stack-info-frame");
                    const level = Number(result.frame?.level);
                    if (
                        epoch === this.executionEpoch &&
                        !this.running &&
                        Number.isInteger(thread) &&
                        thread > 0 &&
                        Number.isInteger(level) &&
                        level >= 0
                    ) {
                        this.confirmThread(thread);
                        this.selectedFrame = { thread, level };
                    }
                } catch {
                    // No stack (or a running target) is legitimate; a transport failure uses the MI closed path.
                }
                if (this.breakpoints.size || this.dataBreakpoints.size) this.breakpointSyncPending = true;
                await this.reconcileBreakpoints();
            } else if (this.breakpoints.size || this.dataBreakpoints.size) this.breakpointSyncPending = true;
            this.invalidateVariables();
        }
    }
    async setExpression(args) {
        if (typeof args.value !== "string" || !args.value.trim())
            throw debugError("valueRequired", "Provide an expression value");
        const expression = String(args.expression || "").trim();
        await this.evaluate(args);
        // Find the root by its expression: STL preparation may have materialized additional nodes.
        const root = [...this.variableStore.nodes.values()]
            .reverse()
            .find((entry) => entry.expression === expression && entry.root === entry);
        if (!root?.item.name || root.readOnly)
            throw debugError("expressionReadOnly", "Expression is read only or unavailable");
        const generation = this.variableStore.snapshot(root.frame);
        const attributes = await this.mi.command(`-var-show-attributes ${quote(root.item.name)}`);
        this.variableStore.check(generation);
        if ((attributes.attr ?? attributes.status) !== "editable")
            throw debugError("expressionNotEditable", "GDB expression is not editable");
        await this.mi.command(`-var-assign ${quote(root.item.name)} ${quote(args.value)}`);
        this.variableStore.check(generation);
        const frame = root.frame;
        await this.clearVariables({ defer: true });
        this.selectedFrame = frame;
        const refreshed = await this.evaluate({ expression: args.expression });
        this.invalidateVariables();
        const { result: value, ...metadata } = refreshed;
        return { value, ...metadata };
    }
    async handle(command, args) {
        if (["restart", "writeMemory", "setExpression", "setVariable"].includes(command))
            this.runtimeVerifier?.invalidate();
        switch (command) {
            case "initialize":
                this.clientCapabilities = { ...args };
                return {
                    supportsConfigurationDoneRequest: true,
                    supportsFunctionBreakpoints: true,
                    supportsConditionalBreakpoints: true,
                    supportsDataBreakpoints: sessionCapability(this, "dataBreakpoints", true),
                    supportsSetVariable: true,
                    supportsSetExpression: true,
                    supportsEvaluateForHovers: true,
                    supportsDelayedStackTraceLoading: true,
                    supportsReadMemoryRequest: true,
                    supportsWriteMemoryRequest: true,
                    supportsRestartRequest: sessionCapability(this, "supportsRestart", this.mode !== "external"),
                    supportsTerminateRequest: true
                };
            case "launch":
                return this.launch(args, false);
            case "attach":
                return this.launch(args, true);
            case "configurationDone":
                if (this.config.attach) this.reportStop(new StoppedEvent("pause", this.stopThreadId()));
                else await this.enter();
                return {};
            case "setExceptionBreakpoints":
                return {};
            case "setBreakpoints":
                return this.setBreakpoints(args, false);
            case "setFunctionBreakpoints":
                return this.setBreakpoints(args, true);
            case "dataBreakpointInfo":
                if (!sessionCapability(this, "dataBreakpoints", true))
                    return {
                        dataId: null,
                        description: "Data breakpoints are unavailable with the active debug backend"
                    };
                return this.dataBreakpoints.info(args);
            case "setDataBreakpoints":
                if (!sessionCapability(this, "dataBreakpoints", true))
                    return {
                        breakpoints: (args.breakpoints || []).map(() => ({
                            verified: false,
                            message: "Data breakpoints are unavailable with the active debug backend"
                        }))
                    };
                return this.dataBreakpoints.set(args);
            case "emberprobe.sidebarDataBreakpoints":
                if (!sessionCapability(this, "dataBreakpoints", true))
                    throw Object.assign(new Error("Data breakpoints are unavailable with the active debug backend"), {
                        i18nKey: "backend.dataBreakpoints"
                    });
                return this.dataBreakpoints.request(args);
            case "threads": {
                if (this.running) return { threads: this.cachedThreads() };
                let result;
                try {
                    result = await this.mi.command("-thread-info");
                } catch (error) {
                    this.checkRequest();
                    if (/cannot execute this command while the target is running/i.test(error.message || ""))
                        return { threads: this.cachedThreads() };
                    throw error;
                }
                this.checkRequest();
                const threads = threadList(result);
                // The client re-reads the list after every stop, so this is also the point where a
                // task that vanished without a =thread-exited record gets pruned.
                if (this.threadAware) this.recalibrate(threads.map((t) => t.id));
                this.rememberThreads(threads);
                return {
                    threads: threads.map((t) => ({
                        id: Number(t.id),
                        name: t.name || t["target-id"] || `Thread ${t.id}`
                    }))
                };
            }
            case "stackTrace": {
                this.paused();
                const thread = Number(args.threadId);
                const generation = this.variableStore.snapshot({ thread });
                if (!Number.isInteger(thread) || thread < 1) throw new Error("Invalid thread");
                const start = args.startFrame ?? 0;
                const levels = args.levels || 20;
                if (
                    !Number.isSafeInteger(start) ||
                    start < 0 ||
                    !Number.isSafeInteger(levels) ||
                    levels < 1 ||
                    levels > 1000 ||
                    start + levels > 0x7fffffff
                )
                    throw new Error("Stack paging requires a nonnegative start and levels <= 1000");
                await this.ensureThread(thread);
                this.variableStore.check(generation);
                this.selectedFrame = undefined;
                await this.mi.command(`-thread-select ${thread}`);
                this.variableStore.check(generation);
                let result;
                try {
                    result = await this.mi.command(`-stack-list-frames ${start} ${start + levels - 1}`);
                } catch (error) {
                    this.variableStore.check(generation);
                    if (start === 0 || !/^-?stack-list-frames: Not enough frames in stack\.$/.test(error.message))
                        throw error;
                    // A full page does not establish the total depth. GDB errors when the next
                    // page starts past the end; confirm that boundary within a traversal budget.
                    const limit = Math.min(start + 1, 1000);
                    const info = await this.mi.command(`-stack-info-depth ${limit}`);
                    this.variableStore.check(generation);
                    if (!/^\d+$/.test(info.depth || "")) throw error;
                    const depth = Number(info.depth);
                    if (!Number.isSafeInteger(depth) || depth < 0 || depth >= limit || depth > start) throw error;
                    return { stackFrames: [], totalFrames: depth };
                }
                this.variableStore.check(generation);
                const frames = (result.stack || []).map((entry) => entry.frame || entry);
                return {
                    ...(frames.length < levels ? { totalFrames: start + frames.length } : {}),
                    stackFrames: frames.map((f) => ({
                        id: this.handleFor({
                            kind: "frame",
                            thread,
                            level: Number(f.level),
                            file: f.fullname || f.file
                        }),
                        name: f.func || f.addr,
                        line: Number(f.line) || 0,
                        column: 0,
                        instructionPointerReference: f.addr,
                        source:
                            f.fullname || f.file
                                ? {
                                      name: path.basename(f.fullname || f.file),
                                      path: this.mapSource(f.fullname || f.file)
                                  }
                                : undefined
                    }))
                };
            }
            case "scopes": {
                const frame = this.reference(args.frameId, "frame");
                return {
                    scopes: [
                        ["Locals & Arguments", "locals", false],
                        ["Globals", "globals", true],
                        [`Statics: ${frame.file ? path.basename(frame.file) : "<unknown file>"}`, "statics", true],
                        ["Registers", "registers", false]
                    ].map(([name, scopeKind, expensive]) => ({
                        name,
                        expensive,
                        ...(scopeKind === "locals" ? { presentationHint: "locals" } : {}),
                        variablesReference: this.handleFor({ kind: "scope", scopeKind, frame, frameId: args.frameId })
                    }))
                };
            }
            case "variables":
                return this.variableStore.variables(args);
            case "evaluate":
                return this.evaluate(args);
            case "emberprobe.rtosSnapshot":
                if (!sessionCapability(this, "rtos", true))
                    throw Object.assign(
                        new Error("RTOS task inspection is unavailable with the active debug backend"),
                        {
                            code: "BACKEND_UNSUPPORTED",
                            i18nKey: "backend.rtos"
                        }
                    );
                return new FreeRtosSnapshot(this).snapshot(args);
            case "emberprobe.listBreakpoints":
                return listAdapterBreakpoints(this);
            case "emberprobe.setLanguage":
                this.lang = adapterLanguage(args.lang);
                return {};
            case "setExpression":
                return this.setExpression(args);
            case "setVariable": {
                const result = await this.variableStore.setVariable(args);
                this.invalidateVariables();
                return result;
            }
            case "readMemory":
            case "writeMemory":
                return this.memory(command, args);
            case "pause":
                if (!this.running && this.ready) {
                    const event = new StoppedEvent("pause", this.stopThreadId());
                    /** @type {any} */ (event.body).allThreadsStopped = true;
                    this.sendEvent(event);
                    return {};
                }
                await this.interrupt();
                return {};
            case "continue":
            case "next":
            case "stepIn":
            case "stepOut": {
                this.paused();
                // --thread is atomic, unlike -thread-select followed by the command, which would act
                // on whatever task the user last browsed. Never combine it with --all.
                const thread = await this.ensureThread(args.threadId);
                if (
                    command !== "continue" &&
                    this.rtosAware &&
                    thread !== null &&
                    Number.isInteger(this.thread) &&
                    this.thread >= 1 &&
                    thread !== this.thread
                ) {
                    throw Object.assign(
                        new Error(
                            `Cannot ${command} blocked/non-current RTOS task ${thread}; current running task is ${this.thread}. Step task ${this.thread} or set a breakpoint and continue.`
                        ),
                        { code: "DEBUG_THREAD_NOT_CURRENT" }
                    );
                }
                this.controlPending = true;
                try {
                    const operation = { continue: "continue", next: "next", stepIn: "step", stepOut: "finish" }[
                        command
                    ];
                    await this.execute(`-exec-${operation}${thread === null ? "" : ` --thread ${thread}`}`);
                } finally {
                    this.controlPending = false;
                    if (!this.running && this.varCleanupWaitingForStop) {
                        this.varCleanupWaitingForStop = false;
                        void this.drainVariableCleanup();
                    }
                }
                return command === "continue" ? { allThreadsContinued: true } : {};
            }
            case "restart":
                if (this.config.servertype === "external")
                    throw debugError("externalRestartUnsupported", "External GDB restart is unsupported");
                if (this.config.serverGroup)
                    throw debugError(
                        "groupRestartUnsupported",
                        "Shared serverGroup restart is unsupported; stop all cores before resetting"
                    );
                await this.interrupt();
                this.controlPending = true;
                try {
                    await this.clearVariables({ defer: true });
                    await this.debugImages.hooks("preResetCommands");
                    await this.mi.command(`-interpreter-exec console ${quote("monitor reset halt")}`);
                    await this.debugImages.hooks("postResetCommands");
                    // A reset destroys every TCB, so the confirmed task list has to be rebuilt.
                    if (this.rtosAware) await this.seedThreads();
                    await this.enter();
                } finally {
                    this.controlPending = false;
                    if (!this.running && this.varCleanupWaitingForStop) {
                        this.varCleanupWaitingForStop = false;
                        void this.drainVariableCleanup();
                    }
                }
                return {};
            case "disconnect":
            case "terminate":
                this.beginDisconnect();
                if (this.config.servertype === "external") await this.closeExternal();
                else {
                    await closeManaged(this, args);
                    await this.mi.stop();
                }
                return {};
            default:
                throw new Error(`Unsupported debug request: ${command}`);
        }
    }
    async memory(command, args) {
        this.paused();
        if (!/^(?:0x[\da-f]+|\d+)$/i.test(args.memoryReference || ""))
            throw debugError("invalidMemoryAddress", "Invalid memory address");
        if (!Number.isSafeInteger(args.offset || 0)) throw debugError("invalidMemoryOffset", "Invalid memory offset");
        const address = BigInt(args.memoryReference) + BigInt(args.offset || 0);
        if (address < 0n || address > 0xffffffffn)
            throw debugError("memoryOutOfRange", "Memory address outside Cortex-M range");
        const location = `0x${address.toString(16)}`;
        if (command === "readMemory") {
            if (!Number.isInteger(args.count) || args.count < 0 || args.count > 65536)
                throw debugError("memoryReadLimit", "Memory read limit is 65536 bytes");
            if (address + BigInt(args.count) > 0x100000000n)
                throw debugError("memoryRangeOverflow", "Memory range overflow");
            if (!args.count) return { address: location, data: "" };
            const generation = this.variableStore.snapshot();
            const result = await this.mi.command(`-data-read-memory-bytes ${location} ${args.count}`);
            this.variableStore.check(generation);
            let cursor = address;
            let hex = "";
            for (const block of result.memory || []) {
                if (BigInt(block.begin) !== cursor || !/^(?:[\da-f]{2})*$/i.test(block.contents)) break;
                hex += block.contents;
                cursor += BigInt(block.contents.length / 2);
            }
            const bytes = Buffer.from(hex, "hex").subarray(0, args.count);
            return { address: location, data: bytes.toString("base64"), unreadableBytes: args.count - bytes.length };
        }
        if (
            typeof args.data !== "string" ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.data)
        )
            throw debugError("invalidMemoryData", "Invalid base64 memory data");
        const bytes = Buffer.from(args.data, "base64");
        if (bytes.length > 65536 || address + BigInt(bytes.length) > 0x100000000n)
            throw debugError("memoryWriteLimit", "Memory write limit exceeded");
        if (bytes.length) {
            await this.mi.command(`-data-write-memory-bytes ${location} ${bytes.toString("hex")}`);
            // Invalidating "stacks" makes VS Code refetch the call stack and redraw the current-line
            // decoration, so live-tuning writes would flash the editor. Raw memory writes target
            // data, not registers: keep the frames and refresh only the variables shown in them.
            await this.clearVariables({ defer: true, keepFrames: true });
            this.invalidateVariables(["variables"]);
        }
        return { bytesWritten: bytes.length, offset: 0 };
    }
}

module.exports = { EmberDebugSession };
