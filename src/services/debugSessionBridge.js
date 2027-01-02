"use strict";
const { withWriteAccessStatus, assertSidebarWriteCurrent } = require("../writeAccess");
const { validateWritePreconditions, verifyWritePreconditions } = require("../writePreconditions");
const { isSupportedDebugSession } = require("./debugConfiguration");

const MAX_READ_BYTES = 4096;
// Memory is frozen while paused, so a larger fixed object is read as consecutive DAP blocks and stays
// consistent. The cap matches the adapter's readMemory limit and the runtime object size limit.
const MAX_PAUSED_ITEM_BYTES = 65536;
const SNAPSHOT_INITIAL_DELAY_MS = 180;
const SNAPSHOT_RETRY_DELAYS_MS = Object.freeze([150, 300, 600, 1000]);
// A paused snapshot is one-shot rather than a sampling cycle. Each runtime object may read up to the
// paused object limit in at most this many reads (an opened composite is prefetched whole, so most
// members cost none); the time limit only stops a stalled adapter, and resuming cancels the read anyway.
const MAX_PAUSED_RUNTIME_READS = 256;
const PAUSED_RUNTIME_READ_MS = 5000;
const CONTROL_TIMEOUT_MS = 7000;

function sessionFolderKey(session) {
    return session?.workspaceFolder?.uri?.toString?.() || "";
}

// Bounded description/text of a stopped event (the adapter sets them for data breakpoint hits); other stops have none.
function stopDetails(body) {
    const pick = (value) => (typeof value === "string" && value ? value.slice(0, 512) : undefined);
    const description = pick(body?.description);
    const text = pick(body?.text);
    if (!description && !text) return null;
    return { ...(description ? { description } : {}), ...(text ? { text } : {}) };
}

function unwrapResponse(value) {
    return value && typeof value === "object" && value.body && typeof value.body === "object"
        ? value.body
        : value || {};
}

// While paused, reads in flight at once; each is still one DAP readMemory request.
const MAX_PAUSED_PARALLEL_READS = 4;
// Gaps up to this many bytes between two groups are read along when both lie in one writable RAM section.
const MAX_PAUSED_GAP_BYTES = 32;

function mergeReadPlan(items, maxBytes = MAX_READ_BYTES, ramRanges = []) {
    const sorted = (items || [])
        .filter((item) => Number.isFinite(Number(item.address)) && Number(item.size) > 0)
        .map((item) => ({ ...item, address: Number(item.address), size: Number(item.size) }))
        .sort((a, b) => a.address - b.address || a.size - b.size);
    // RAM has no read side effects, and a section never spans unmapped or peripheral addresses.
    const sameSection = (start, end) => ramRanges.some((range) => start >= range.start && end <= range.end);
    const groups = [];
    for (const item of sorted) {
        const last = groups[groups.length - 1];
        const end = item.address + item.size;
        const lastEnd = last ? last.address + last.size : 0;
        const joins =
            last &&
            end - last.address <= maxBytes &&
            (item.address <= lastEnd ||
                (item.address - lastEnd <= MAX_PAUSED_GAP_BYTES && sameSection(last.address, Math.max(end, lastEnd))));
        if (joins) {
            last.size = Math.max(last.size, end - last.address);
            last.items.push(item);
        } else {
            groups.push({ address: item.address, size: item.size, items: [item] });
        }
    }
    return groups;
}

// Runs `task` over `values` with at most `limit` in flight and keeps the results in order; after a
// failure no further task starts.
async function mapLimited(values, limit, task) {
    const results = new Array(values.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
        while (!failed && next < values.length) {
            const index = next++;
            try {
                results[index] = await task(values[index]);
            } catch (error) {
                failed = true;
                throw error;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
    return results;
}

class DebugSessionBridge {
    constructor(options = {}) {
        this.schedule = options.schedule || setTimeout;
        this.cancel = options.cancel || clearTimeout;
        this.now = options.now || Date.now;
        this.getReadPlan = options.getReadPlan || (() => []);
        this.onSamples = options.onSamples || (() => {});
        this.onStatus = options.onStatus || (() => {});
        this.onError = options.onError || (() => {});
        this.onTargetState = options.onTargetState || (() => {});
        this.beforePausedRead = options.beforePausedRead || (async () => {});
        // Writable RAM sections of the selected ELF, for merging small gaps between paused reads.
        this.getRamSectionRanges = options.getRamSectionRanges || (() => []);
        this.allSessions = new Map();
        this.sessions = new Map();
        this.sessionContexts = options.trackSessions === false ? null : new Map();
        this.selectedSessionId = "";
        this.contextSessionId = "";
        this.intentEnabled = false;
        this.workspaceKey = "";
        this.paused = false;
        this.capabilities = { read: null, write: null, restart: null, functionBreakpoints: null };
        this.stopReason = "";
        this.stopDetails = null;
        this.threadId = null;
        this.stopEpoch = 0;
        this.inspectionEpoch = 0;
        this.stateWaiters = new Set();
        this.epoch = 0;
        this.timer = null;
        this.polling = false;
        this.writing = false;
        this.refreshAfterWrite = false;
        this.consecutiveErrors = 0;
        this.snapshotPending = false;
        this.snapshotReady = false;
        this.controlTimeoutMs = Number.isFinite(options.controlTimeoutMs)
            ? Math.max(1, Number(options.controlTimeoutMs))
            : CONTROL_TIMEOUT_MS;
        this.controlInFlight = null;
        this.transitionKind = "";
        this.transitionCommand = "";
        this.transitionRequestSeq = null;
        this.replRequests = new Set();
        // Variables view / memory writes the UI sent; their success refreshes the paused snapshot.
        this.writeRequests = new Set();
        this.peripheralBusy = false;
    }

    get replBusy() {
        return this.replRequests.size > 0;
    }

    get activeSession() {
        if (this.selectedSessionId) return this.sessions.get(this.selectedSessionId) || null;
        if (this.sessions.size !== 1) return null;
        return this.sessions.values().next().value;
    }

    get hasSession() {
        return this.sessions.size > 0;
    }
    get hasAnySession() {
        return this.allSessions.size > 0;
    }
    get conflict() {
        return this.sessions.size > 1 && !this.activeSession;
    }
    get canRead() {
        return !!(
            this.intentEnabled &&
            !this.peripheralBusy &&
            this.paused &&
            !this.transitionKind &&
            !this.replBusy &&
            !this.conflict &&
            this.activeSession &&
            this.capabilities.read
        );
    }
    get canWrite() {
        return !!(this.canRead && this.snapshotReady && this.capabilities.write);
    }

    // A paused DAP write needs a snapshot of this stop, not live-sampling intent: Agent writes
    // prime that snapshot themselves while sampling is off (prepareWriteSnapshot).
    get canWritePaused() {
        return !!(
            this.paused &&
            !this.transitionKind &&
            !this.replBusy &&
            !this.conflict &&
            this.activeSession &&
            this.capabilities.read &&
            this.capabilities.write &&
            this.snapshotReady
        );
    }

    agentStatus() {
        let state = "none";
        if (this.conflict || (this.allSessions.size && !this.hasSession)) state = "conflict";
        else if (this.hasSession) state = this.paused ? "paused" : "running";
        const session = this.activeSession;
        return {
            state,
            paused: state === "paused",
            reason: this.stopReason,
            // A data breakpoint stop names the variable and, when GDB reports them, its old and new values.
            ...(this.stopDetails ? { stop: { ...this.stopDetails } } : {}),
            threadId: this.threadId,
            epoch: this.stopEpoch,
            session: session
                ? {
                      id: session.id,
                      name: session.name || session.configuration?.name || "debugger",
                      workspace: session.workspaceFolder?.uri?.fsPath || sessionFolderKey(session)
                  }
                : null,
            capabilities: { ...this.capabilities },
            sessions: [...this.sessions.values()].map((candidate) => ({
                id: candidate.id,
                name: candidate.name || candidate.configuration?.name || "debugger",
                serverGroup: candidate.configuration?.serverGroup || "",
                targetProcessor: candidate.configuration?.targetProcessor ?? 0,
                workspace: candidate.workspaceFolder?.uri?.fsPath || sessionFolderKey(candidate),
                paused: this.sessionContexts?.get(candidate.id)?.paused ?? this.paused
            }))
        };
    }

    selectSession(selector = {}) {
        if (this.controlInFlight || this.writing || this.peripheralBusy || this.replBusy)
            throw Object.assign(new Error("Wait for the current debug operation before selecting another session"), {
                code: "DEBUG_CONTROL_BUSY"
            });
        const { sessionId, serverGroup, targetProcessor } = selector;
        if (
            (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId)) ||
            (serverGroup !== undefined && (typeof serverGroup !== "string" || !serverGroup)) ||
            (targetProcessor !== undefined && (!Number.isInteger(targetProcessor) || targetProcessor < 0)) ||
            (sessionId === undefined && serverGroup === undefined)
        )
            throw Object.assign(new Error("Select a sessionId or a serverGroup with an unambiguous core"), {
                code: "DEBUG_SESSION_SELECTION_INVALID"
            });
        const matches = [...this.sessions.values()].filter(
            (session) =>
                (sessionId === undefined || session.id === sessionId) &&
                (serverGroup === undefined || session.configuration?.serverGroup === serverGroup) &&
                (targetProcessor === undefined || session.configuration?.targetProcessor === targetProcessor)
        );
        if (matches.length !== 1)
            throw Object.assign(new Error("The debugger selection does not identify one session in this workspace"), {
                code: matches.length ? "DEBUG_SESSION_CONFLICT" : "DEBUG_SESSION_NOT_ACTIVE"
            });
        this.selectedSessionId = matches[0].id;
        this._recomputeSessions();
        this._schedule(SNAPSHOT_INITIAL_DELAY_MS);
        return this.agentStatus();
    }

    assertUniqueSession() {
        if (this.conflict || (this.allSessions.size && !this.hasSession))
            throw Object.assign(new Error("More than one debugger session matches this workspace"), {
                code: "DEBUG_SESSION_CONFLICT"
            });
        if (!this.activeSession)
            throw Object.assign(new Error("No debugger session is active for this workspace"), {
                code: "DEBUG_SESSION_NOT_ACTIVE"
            });
        return this.activeSession;
    }

    assertPausedAccess(options = {}) {
        this.assertUniqueSession();
        if (this.replBusy)
            throw Object.assign(new Error("Wait for the GDB console command to finish"), {
                code: "DEBUG_CONTROL_BUSY"
            });
        if (!this.paused)
            throw Object.assign(new Error("The debugger target must be paused"), { code: "TARGET_NOT_PAUSED" });
        if (this.transitionKind)
            throw Object.assign(new Error("The debugger execution control is in progress"), {
                code: "DEBUG_STATE_TRANSITION",
                details: { transition: this.transitionKind }
            });
        if (this.capabilities.read !== true)
            throw Object.assign(new Error("The debugger does not support DAP readMemory"), {
                code: "DEBUG_MEMORY_READ_UNSUPPORTED"
            });
        if (options.write && this.capabilities.write !== true)
            throw Object.assign(new Error("The debugger does not support DAP writeMemory"), {
                code: "DEBUG_MEMORY_WRITE_UNSUPPORTED"
            });
        return this.activeSession;
    }

    status(extra = {}) {
        let mode = "standalone-sampling";
        let key = this.intentEnabled ? "sb.sampling" : "sb.stopped";
        let source = "openocd";
        if (this.conflict || (this.allSessions.size && !this.hasSession)) {
            mode = "debug-session-conflict";
            key = "live.debugConflict";
            source = "dap";
        } else if (this.hasSession) {
            source = "dap";
            if (!this.paused) {
                mode = "debug-running-waiting";
                key = "live.debugWaiting";
            } else if (!this.intentEnabled) {
                mode = "debug-disabled";
                key = "sb.stopped";
            } else if (this.capabilities.read === false) {
                mode = "debug-paused-unsupported";
                key = "live.dapReadUnsupported";
            } else if (!this.snapshotReady) {
                mode = "debug-paused-reading";
                key = this.consecutiveErrors
                    ? this.snapshotPending
                        ? "live.dapRetrying"
                        : "live.dapFailed"
                    : "live.dapReading";
            } else {
                mode = "debug-paused-ready";
                key = "live.dapReady";
            }
        }
        return withWriteAccessStatus({
            running: this.intentEnabled,
            mode,
            intentEnabled: this.intentEnabled,
            canRead: this.canRead,
            canWrite: this.canWrite,
            snapshotReady: this.snapshotReady,
            source,
            key,
            ...extra
        });
    }

    setWorkspace(folder) {
        this.workspaceKey = folder?.uri?.toString?.() || folder?.toString?.() || "";
        this._recomputeSessions();
    }

    attach(session) {
        if (!session || !isSupportedDebugSession(session)) return;
        if (this.sessionContexts && !this.sessionContexts.has(session.id)) {
            const context = new DebugSessionBridge({ trackSessions: false });
            context.attach(session);
            this.sessionContexts.set(session.id, context);
        }
        this.allSessions.set(session.id, session);
        this._recomputeSessions();
    }

    detach(session) {
        if (!session) return;
        this.allSessions.delete(session.id);
        this.sessionContexts?.get(session.id)?.dispose();
        this.sessionContexts?.delete(session.id);
        this._recomputeSessions();
    }

    _recomputeSessions() {
        const previous = [...this.sessions.keys()].sort().join("|");
        const matching = [...this.allSessions.entries()].filter(([, session]) => {
            const key = sessionFolderKey(session);
            return !this.workspaceKey || !key || key === this.workspaceKey;
        });
        this.sessions = new Map(matching);
        if (this.selectedSessionId && !this.sessions.has(this.selectedSessionId)) this.selectedSessionId = "";
        const current = [...this.sessions.keys()].sort().join("|");
        const activeId = this.activeSession?.id || "";
        const changed = this.sessionContexts ? activeId !== this.contextSessionId : previous !== current;
        this.contextSessionId = activeId;
        if (changed) {
            this.paused = false;
            this.capabilities = { read: null, write: null, restart: null, functionBreakpoints: null };
            this.stopReason = "";
            this.stopDetails = null;
            this.threadId = null;
            this.stopEpoch += 1;
            this.snapshotPending = false;
            this.snapshotReady = false;
            this.transitionKind = "";
            this.transitionCommand = "";
            this.transitionRequestSeq = null;
            this.replRequests.clear();
            this.writeRequests.clear();
            const context = this.sessionContexts?.get(activeId);
            if (context) {
                for (const field of [
                    "paused",
                    "stopReason",
                    "stopDetails",
                    "threadId",
                    "transitionKind",
                    "transitionCommand",
                    "transitionRequestSeq"
                ])
                    this[field] = context[field];
                this.capabilities = { ...context.capabilities };
                this.replRequests = new Set(context.replRequests);
                this.snapshotPending = this.intentEnabled && this.paused;
            }
            this._invalidate();
        }
        this.onStatus(this.status());
        this._notifyState();
    }

    setIntent(enabled) {
        const changed = this.intentEnabled !== !!enabled;
        this.intentEnabled = !!enabled;
        if (changed) {
            this._invalidate();
            this.snapshotReady = false;
            this.snapshotPending = this.intentEnabled && this.paused;
            this.consecutiveErrors = 0;
        }
        this.onStatus(this.status());
        this._schedule(SNAPSHOT_INITIAL_DELAY_MS);
    }

    resamplePaused() {
        if (!this.intentEnabled || !this.paused || !this.hasSession || this.conflict) return;
        if (this.writing) {
            this.refreshAfterWrite = true;
            return;
        }
        this.snapshotPending = true;
        this._schedule(0);
    }

    refreshSnapshot() {
        if (!this.intentEnabled || !this.paused || !this.hasSession || this.conflict) return;
        // The target is still paused, so a changed read plan must not abort an in-flight write;
        // refresh once the write has published its own snapshot.
        if (this.writing) {
            this.refreshAfterWrite = true;
            return;
        }
        this._invalidate();
        this.consecutiveErrors = 0;
        this.snapshotReady = false;
        this.snapshotPending = true;
        this.onStatus(this.status());
        this._schedule(SNAPSHOT_INITIAL_DELAY_MS);
    }

    handleRequest(session, message) {
        if (
            !session ||
            (!this.allSessions.has(session.id) && !this.sessions.has(session.id)) ||
            message?.type !== "request"
        )
            return;
        this.sessionContexts?.get(session.id)?.handleRequest(session, message);
        if (!this.sessions.has(session.id)) return;
        if (this.sessionContexts && this.activeSession?.id !== session.id) return;
        if (
            session.type === "emberprobe" &&
            message.command === "evaluate" &&
            message.arguments?.context === "repl" &&
            Number.isInteger(message.seq)
        ) {
            this.replRequests.add(message.seq);
            this.stopEpoch += 1;
            this.inspectionEpoch += 1;
            this._invalidate();
            this.snapshotPending = false;
            this.snapshotReady = false;
            this.onTargetState({ state: "transition", transition: "repl", epoch: this.stopEpoch, session });
            this.onStatus(this.status());
            return;
        }
        if (["setVariable", "setExpression", "writeMemory"].includes(message.command)) {
            this.inspectionEpoch += 1;
            if (Number.isInteger(message.seq)) this.writeRequests.add(message.seq);
        }
        const transitions = {
            next: "step",
            stepIn: "step",
            stepOut: "step",
            restart: "reset",
            pause: "pause",
            continue: "continue",
            disconnect: "terminate",
            terminate: "terminate"
        };
        const transition = transitions[message.command];
        if (!transition) return;
        this.transitionKind = transition;
        this.transitionCommand = message.command;
        this.transitionRequestSeq = Number.isInteger(message.seq) ? message.seq : null;
        this._invalidate();
        this.snapshotPending = false;
        this.snapshotReady = false;
        this.onTargetState({
            state: "transition",
            transition,
            command: message.command,
            epoch: this.stopEpoch,
            session
        });
        this.onStatus(this.status());
    }

    handleMessage(session, message) {
        if (!session || (!this.allSessions.has(session.id) && !this.sessions.has(session.id)) || !message) return;
        const context = this.sessionContexts?.get(session.id);
        const wasPaused = context?.paused;
        context?.handleMessage(session, message);
        if (!this.sessions.has(session.id)) return;
        if (this.sessionContexts && this.activeSession?.id !== session.id) {
            // Background sessions only expose their paused flag in agentStatus().
            if (context?.paused !== wasPaused) {
                this.onStatus(this.status());
                this._notifyState();
            }
            return;
        }
        if (
            message.type === "response" &&
            message.command === "evaluate" &&
            this.replRequests.delete(message.request_seq)
        ) {
            if (!this.replBusy) {
                this._invalidate();
                this.inspectionEpoch += 1;
                this.snapshotReady = false;
                this.snapshotPending = this.intentEnabled && this.paused;
                this.consecutiveErrors = 0;
                this.onTargetState({
                    state: this.paused ? "stopped" : "continued",
                    transition: "repl",
                    epoch: this.stopEpoch,
                    session
                });
                this.onStatus(this.status());
                this._schedule(SNAPSHOT_INITIAL_DELAY_MS);
            }
            return;
        }
        const failedTransition =
            message.type === "response" &&
            message.success === false &&
            this.transitionKind &&
            (message.command === this.transitionCommand ||
                (this.transitionRequestSeq !== null && message.request_seq === this.transitionRequestSeq));
        if (failedTransition) {
            const transition = this.transitionKind;
            this.transitionKind = "";
            this.transitionCommand = "";
            this.transitionRequestSeq = null;
            this._invalidate();
            this.snapshotPending = this.intentEnabled && this.paused;
            this.snapshotReady = false;
            this.onTargetState({
                state: "transition-failed",
                transition,
                command: message.command,
                epoch: this.stopEpoch,
                session
            });
            this.onStatus(this.status());
            this._schedule(SNAPSHOT_INITIAL_DELAY_MS);
            return;
        }
        if (message.type === "response" && message.command === "initialize" && message.success !== false) {
            const body = unwrapResponse(message);
            this.capabilities.read = body.supportsReadMemoryRequest === true;
            this.capabilities.write = body.supportsWriteMemoryRequest === true;
            this.capabilities.restart = body.supportsRestartRequest === true;
            this.capabilities.functionBreakpoints = body.supportsFunctionBreakpoints === true;
            if (this.intentEnabled && this.paused && this.capabilities.read && !this.snapshotReady)
                this.snapshotPending = true;
            this.onStatus(this.status());
            this._notifyState();
            this._schedule(SNAPSHOT_INITIAL_DELAY_MS);
            return;
        }
        if (message.type === "event" && message.event === "capabilities") {
            const capabilities = message.body?.capabilities || {};
            for (const [name, key] of [
                ["read", "supportsReadMemoryRequest"],
                ["write", "supportsWriteMemoryRequest"],
                ["restart", "supportsRestartRequest"],
                ["functionBreakpoints", "supportsFunctionBreakpoints"]
            ])
                if (Object.hasOwn(capabilities, key)) this.capabilities[name] = capabilities[key] === true;
            this.onStatus(this.status());
            return;
        }
        if (
            message.type === "response" &&
            ["setVariable", "setExpression", "writeMemory"].includes(message.command) &&
            this.writeRequests.delete(message.request_seq)
        ) {
            // Target memory changed while paused; the watch must not keep showing the pre-write snapshot.
            // EmberProbe's own write (this.writing) verifies and publishes the new values itself.
            if (message.success !== false && !this.writing) this.refreshSnapshot();
            return;
        }
        if (message.type !== "event") return;
        if (message.event === "invalidated" || message.event === "thread") this.inspectionEpoch += 1;
        if (message.event === "invalidated" && !this.writing) this.refreshSnapshot();
        if (message.event === "stopped") {
            const transition = this.transitionKind;
            this.transitionKind = "";
            this.transitionCommand = "";
            this.transitionRequestSeq = null;
            this.paused = true;
            this.stopReason = String(message.body?.reason || "paused");
            this.stopDetails = stopDetails(message.body);
            this.threadId = Number.isInteger(message.body?.threadId) ? message.body.threadId : this.threadId;
            this.stopEpoch += 1;
            this.consecutiveErrors = 0;
            this._invalidate();
            this.snapshotReady = false;
            this.snapshotPending = this.intentEnabled;
            this.onTargetState({
                state: "stopped",
                transition,
                epoch: this.stopEpoch,
                reason: this.stopReason,
                session
            });
            this.onStatus(this.status());
            this._notifyState();
            this._schedule(SNAPSHOT_INITIAL_DELAY_MS);
        } else if (message.event === "continued") {
            const transition = this.transitionKind;
            if (transition === "continue" || transition === "reset") {
                this.transitionKind = "";
                this.transitionCommand = "";
                this.transitionRequestSeq = null;
            }
            this.paused = false;
            this.stopReason = "";
            this.stopDetails = null;
            if (Number.isInteger(message.body?.threadId)) this.threadId = message.body.threadId;
            this.stopEpoch += 1;
            this._invalidate();
            this.snapshotPending = false;
            this.snapshotReady = false;
            this.onTargetState({ state: "continued", transition, epoch: this.stopEpoch, session });
            this.onStatus(this.status());
            this._notifyState();
        } else if (message.event === "thread") {
            // A task that exits invalidates the cached id, so the next control action reconciles
            // against the live list instead of stepping a task that no longer exists.
            if (message.body?.reason === "exited" && message.body.threadId === this.threadId) this.threadId = null;
        } else if (message.event === "terminated" || message.event === "exited") {
            this.replRequests.clear();
            this.writeRequests.clear();
            const transition = this.transitionKind;
            this.transitionKind = "";
            this.transitionCommand = "";
            this.transitionRequestSeq = null;
            this.paused = false;
            this.stopReason = message.event;
            this.stopDetails = null;
            this.stopEpoch += 1;
            this._invalidate();
            this.snapshotPending = false;
            this.snapshotReady = false;
            this.onTargetState({ state: message.event, transition, epoch: this.stopEpoch, session });
            this.onStatus(this.status({ mode: "restoring", key: "live.restoring" }));
            this._notifyState();
        }
    }

    _notifyState() {
        const current = this.agentStatus();
        for (const waiter of [...this.stateWaiters]) {
            if (!waiter.predicate(current)) continue;
            this.stateWaiters.delete(waiter);
            this.cancel(waiter.timer);
            waiter.signal?.removeEventListener("abort", waiter.onAbort);
            waiter.resolve(current);
        }
    }

    waitForState(predicate, timeoutMs = CONTROL_TIMEOUT_MS, signal) {
        const current = this.agentStatus();
        if (predicate(current)) return Promise.resolve(current);
        return new Promise((resolve, reject) => {
            const waiter = { predicate, resolve, reject, timer: null, signal, onAbort: null };
            waiter.onAbort = () => {
                this.stateWaiters.delete(waiter);
                this.cancel(waiter.timer);
                reject(Object.assign(new Error("Debug state wait was cancelled"), { code: "DEBUG_CONTROL_CANCELLED" }));
            };
            waiter.timer = this.schedule(() => {
                this.stateWaiters.delete(waiter);
                signal?.removeEventListener("abort", waiter.onAbort);
                reject(
                    Object.assign(new Error("Timed out waiting for debugger state change"), {
                        code: "DEBUG_CONTROL_TIMEOUT",
                        details: { status: this.agentStatus() }
                    })
                );
            }, timeoutMs);
            if (signal?.aborted) {
                waiter.onAbort();
                return;
            }
            signal?.addEventListener("abort", waiter.onAbort, { once: true });
            this.stateWaiters.add(waiter);
        });
    }

    _invalidate() {
        this.epoch += 1;
        if (this.timer) this.cancel(this.timer);
        this.timer = null;
    }

    _schedule(delay) {
        if (!this.canRead || !this.snapshotPending || this.polling || this.writing || this.timer) return;
        this.timer = this.schedule(
            () => {
                this.timer = null;
                this._poll().catch((error) => this.onError(error));
            },
            Math.max(0, delay)
        );
    }

    async _poll() {
        if (!this.canRead || !this.snapshotPending || this.polling) return;
        const session = this.activeSession;
        const epoch = this.epoch;
        this.polling = true;
        try {
            if (epoch !== this.epoch || !this.canRead || !this.snapshotPending) return;
            const plan = this.getReadPlan() || [];
            if (!plan.length) {
                this.snapshotPending = false;
                this.onStatus(this.status({ key: "live.needVar" }));
                return;
            }
            const samples = await this.read(plan, session, epoch);
            if (epoch !== this.epoch || !this.canRead || session !== this.activeSession) return;
            this.consecutiveErrors = 0;
            this.snapshotPending = false;
            this.snapshotReady = true;
            this.onSamples(samples, this.now());
            this.onStatus(this.status());
        } catch (error) {
            if (epoch !== this.epoch) return;
            this.consecutiveErrors += 1;
            const retryDelay = SNAPSHOT_RETRY_DELAYS_MS[this.consecutiveErrors - 1];
            if (retryDelay === undefined) {
                this.snapshotPending = false;
                this.snapshotReady = false;
                this.onError(error);
                this.onStatus(this.status({ key: "live.dapFailed", error: true, message: error.message }));
            } else {
                this.snapshotPending = true;
                this.onStatus(this.status({ key: "live.dapRetrying" }));
            }
        } finally {
            this.polling = false;
            const retryDelay = SNAPSHOT_RETRY_DELAYS_MS[this.consecutiveErrors - 1];
            if (this.snapshotPending) this._schedule(retryDelay === undefined ? SNAPSHOT_INITIAL_DELAY_MS : retryDelay);
        }
    }

    // A range larger than one DAP block is read as consecutive blocks; callers only do so while paused.
    async _readRange(session, address, size, guard) {
        const data = new Uint8Array(size);
        for (let offset = 0; offset < size; offset += MAX_READ_BYTES) {
            guard();
            const count = Math.min(MAX_READ_BYTES, size - offset);
            data.set(await this._readBlock(session, address + offset, count), offset);
            guard();
        }
        return data;
    }
    async _readBlock(session, address, count) {
        if (
            !Number.isSafeInteger(address) ||
            address < 0 ||
            !Number.isInteger(count) ||
            count < 1 ||
            count > MAX_READ_BYTES
        )
            throw Object.assign(new Error("Invalid DAP memory read range"), { code: "INVALID_MEMORY_RANGE" });
        const result = unwrapResponse(
            await session.customRequest("readMemory", {
                memoryReference: `0x${address.toString(16)}`,
                offset: 0,
                count
            })
        );
        if (
            typeof result.data !== "string" ||
            result.data.length !== Math.ceil(count / 3) * 4 ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.data) ||
            (result.unreadableBytes !== undefined && result.unreadableBytes !== 0)
        )
            throw new Error("DAP readMemory returned invalid or incomplete data");
        const data = Uint8Array.from(Buffer.from(result.data, "base64"));
        if (data.length !== count) throw new Error("DAP readMemory returned a partial block");
        return data;
    }

    async readPausedMemory(address, count) {
        const session = this.assertPausedAccess();
        const epoch = this.stopEpoch;
        const data = await this._readBlock(session, Number(address), Number(count));
        if (
            session !== this.activeSession ||
            epoch !== this.stopEpoch ||
            !this.paused ||
            this.transitionKind ||
            this.replBusy
        )
            throw Object.assign(new Error("Target changed during memory read"), { code: "DEBUG_STATE_CHANGED" });
        return data;
    }

    async writePausedMemory(address, bytes) {
        const session = this.assertPausedAccess({ write: true });
        if (this.writing || this.controlInFlight || this.replBusy)
            throw Object.assign(new Error("Another debug operation is in progress"), { code: "DEBUG_CONTROL_BUSY" });
        const epoch = this.stopEpoch;
        const data = Uint8Array.from(bytes || []);
        if (
            !Number.isSafeInteger(Number(address)) ||
            Number(address) < 0 ||
            !data.length ||
            data.length > MAX_READ_BYTES
        )
            throw Object.assign(new Error("Invalid DAP memory write range"), { code: "INVALID_MEMORY_RANGE" });
        this.writing = true;
        try {
            const result = unwrapResponse(
                await session.customRequest("writeMemory", {
                    memoryReference: `0x${Number(address).toString(16)}`,
                    offset: 0,
                    data: Buffer.from(data).toString("base64"),
                    allowPartial: false
                })
            );
            if (
                session !== this.activeSession ||
                epoch !== this.stopEpoch ||
                !this.paused ||
                this.transitionKind ||
                this.replBusy
            )
                throw Object.assign(new Error("The debugger changed during memory write"), {
                    code: "DEBUG_STATE_CHANGED"
                });
            if (Number.isFinite(result.bytesWritten) && result.bytesWritten !== data.length)
                throw Object.assign(new Error("DAP performed a partial peripheral register write"), {
                    code: "PERIPHERAL_WRITE_PARTIAL",
                    details: { requested: data.length, written: result.bytesWritten }
                });
            return { bytesWritten: Number.isFinite(result.bytesWritten) ? result.bytesWritten : data.length };
        } finally {
            this.writing = false;
        }
    }

    // DAP has no capability bit for RTOS awareness, so read the resolved launch configuration.
    isRtosSession(session = this.activeSession) {
        const rtos = session?.configuration?.rtos;
        if (typeof rtos !== "string") return false;
        const name = rtos.trim();
        return name !== "" && name.toLowerCase() !== "none";
    }

    async _selectThread(requestedThreadId) {
        const session = this.assertUniqueSession();
        const explicit = Number.isInteger(requestedThreadId);
        // A cached id means "the task that stopped last", never a stable task identity: GDB renumbers
        // remote threads when one is deleted, so the number can come to denote a different task.
        const cached = explicit ? requestedThreadId : Number.isInteger(this.threadId) ? this.threadId : null;
        // Non-RTOS sessions and running targets keep the original zero-round-trip path.
        if (cached !== null && (!this.isRtosSession(session) || !this.paused)) return cached;
        try {
            const result = unwrapResponse(await session.customRequest("threads", {}));
            const threads = arrayThreads(result.threads).filter((thread) => Number.isInteger(thread?.id));
            if (explicit && !threads.some((thread) => thread.id === requestedThreadId))
                throw Object.assign(new Error(`RTOS task ${requestedThreadId} no longer exists`), {
                    code: "DEBUG_TASK_EXITED"
                });
            if (!threads.length)
                throw Object.assign(new Error("The debugger returned no thread for execution control"), {
                    code: "DEBUG_THREAD_NOT_FOUND"
                });
            // Only an implicit, cached task may fall back to the lowest live task.
            const selected = threads.some((thread) => thread.id === cached)
                ? cached
                : threads.sort((left, right) => left.id - right.id)[0].id;
            this.threadId = selected;
            return selected;
        } catch (error) {
            // An explicit task must never fall back when reconciliation fails. For an implicit
            // cached task, the adapter re-validates the pinned ID before executing it.
            if (!explicit && cached !== null && error.code !== "DEBUG_THREAD_NOT_FOUND") return cached;
            throw error;
        }
    }

    async control(action, requestedThreadId) {
        if (this.controlInFlight || this.writing || this.peripheralBusy || this.replBusy)
            throw Object.assign(new Error("Another debug control action is still in progress"), {
                code: "DEBUG_CONTROL_BUSY",
                details: { action, activeAction: this.controlInFlight?.action || "write" }
            });
        const operationToken = { action };
        this.controlInFlight = operationToken;
        try {
            return await this._control(action, requestedThreadId);
        } finally {
            if (this.controlInFlight === operationToken) this.controlInFlight = null;
        }
    }

    async _control(action, requestedThreadId) {
        const session = this.assertUniqueSession();
        const before = this.agentStatus();
        const mapping = {
            pause: { command: "pause", paused: false, expect: "paused", needsThread: true },
            continue: { command: "continue", paused: true, expect: "running", needsThread: true },
            stepOver: { command: "next", paused: true, expect: "paused", needsThread: true },
            stepIn: { command: "stepIn", paused: true, expect: "paused", needsThread: true },
            stepOut: { command: "stepOut", paused: true, expect: "paused", needsThread: true },
            restart: { command: "restart", paused: null, expect: null, needsThread: false }
        };
        const operation = mapping[action];
        if (!operation)
            throw Object.assign(new Error(`Unsupported debug control action: ${action}`), {
                code: "DEBUG_ACTION_UNSUPPORTED"
            });
        if (action === "restart" && this.capabilities.restart !== true)
            throw Object.assign(new Error("The debugger does not advertise restart support"), {
                code: "DEBUG_ACTION_UNSUPPORTED",
                details: { action }
            });
        if (operation.paused === true && !this.paused)
            throw Object.assign(new Error(`${action} requires a paused target`), { code: "TARGET_NOT_PAUSED" });
        if (operation.paused === false && this.paused)
            throw Object.assign(new Error(`${action} requires a running target`), { code: "DEBUG_STATE_INVALID" });
        const threadId =
            operation.needsThread || Number.isInteger(requestedThreadId)
                ? await this._selectThread(requestedThreadId)
                : Number.isInteger(this.threadId)
                  ? this.threadId
                  : null;
        if (session !== this.activeSession || before.epoch !== this.stopEpoch)
            throw Object.assign(new Error("The selected debugger changed during thread discovery"), {
                code: "DEBUG_STATE_CHANGED"
            });
        const args = action === "restart" ? {} : action === "pause" ? { threadId } : { threadId, singleThread: false };
        const startEpoch = this.stopEpoch;
        const stateAbort = new AbortController();
        const stateOutcome = this.waitForState(
            (next) => {
                if (next.state === "none" || next.state === "conflict" || next.session?.id !== session.id) return true;
                if (next.epoch <= startEpoch) return false;
                if (operation.expect) return next.state === operation.expect;
                return next.state === "running" || next.state === "paused";
            },
            this.controlTimeoutMs,
            stateAbort.signal
        ).then(
            (status) => ({ kind: "state", status, error: null }),
            (error) => ({ kind: "stateError", status: null, error })
        );
        // Some debugger backends emit the conclusive state event but never settle
        // customRequest(). Observe both concurrently so a confirmed transition is not
        // misreported as BRIDGE_TIMEOUT. The mapped promise also absorbs a late reject.
        const requestOutcome = Promise.resolve()
            .then(() => session.customRequest(operation.command, args))
            .then(
                () => ({ kind: "response", status: null, error: null }),
                (error) => ({ kind: "requestError", status: null, error })
            );
        const first = await Promise.race([stateOutcome, requestOutcome]);
        if (first.kind === "requestError") {
            stateAbort.abort();
            if (this.transitionKind) {
                this.transitionKind = "";
                this.transitionCommand = "";
                this.transitionRequestSeq = null;
                this.onStatus(this.status());
            }
            throw first.error || new Error("The debugger rejected the control request");
        }
        const final = first.kind === "response" ? await stateOutcome : first;
        if (final.kind === "stateError") {
            const uncertain =
                final.error?.code === "DEBUG_CONTROL_TIMEOUT" &&
                session === this.activeSession &&
                startEpoch === this.stopEpoch;
            if (uncertain) {
                this.paused = false;
                this.stopReason = "";
                this.stopDetails = null;
                this.stopEpoch += 1;
                this.inspectionEpoch += 1;
                this._invalidate();
                this.snapshotPending = this.snapshotReady = false;
            }
            if (session === this.activeSession && (this.transitionKind || uncertain)) {
                this.transitionKind = "";
                this.transitionCommand = "";
                this.transitionRequestSeq = null;
                this.onStatus(this.status());
            }
            const stateError = final.error || new Error("The debugger state wait failed");
            stateError.details = { ...(stateError.details || {}), action, threadId, before };
            throw stateError;
        }
        const status = final.status;
        if (status.state === "conflict")
            throw Object.assign(new Error("Multiple debugger sessions match this workspace"), {
                code: "DEBUG_SESSION_CONFLICT",
                details: { action, threadId, before, status }
            });
        if (status.state === "none" || status.session?.id !== session.id)
            throw Object.assign(new Error("The debugger session ended during execution control"), {
                code: "DEBUG_SESSION_NOT_ACTIVE",
                details: { action, threadId, before, status }
            });
        return { action, threadId, before, status };
    }

    async read(items, session = this.activeSession, expectedEpoch = null) {
        if (!session || this.conflict) throw new Error("No unique debugger session is available");
        if (!this.capabilities.read) throw new Error("The debugger does not support DAP readMemory");
        await this.beforePausedRead();
        if (session !== this.activeSession || !this.paused || this.transitionKind || this.replBusy)
            throw Object.assign(new Error("Target changed before the paused read"), { code: "DEBUG_STATE_CHANGED" });
        const samples = [];
        const guard = () => {
            if (
                session !== this.activeSession ||
                !this.paused ||
                this.transitionKind ||
                this.replBusy ||
                (expectedEpoch !== null && expectedEpoch !== this.epoch)
            )
                throw Object.assign(new Error("DAP memory read was cancelled by a target state change"), {
                    code: "DEBUG_STATE_CHANGED"
                });
        };
        const fixed = items.filter((item) => !item.runtimeLayout);
        for (const item of fixed.filter((entry) => Number(entry.size) > MAX_PAUSED_ITEM_BYTES))
            samples.push({
                name: item.name,
                bytes: null,
                diagnostic: {
                    code: "LIVE_READ_BUDGET_EXCEEDED",
                    message: `Paused read exceeds the ${MAX_PAUSED_ITEM_BYTES}-byte object limit`
                }
            });
        // Groups merge only touching ranges, so a larger group adds no bytes, only fewer requests.
        let ramRanges = [];
        try {
            ramRanges = this.getRamSectionRanges() || [];
        } catch {
            // Without ELF sections only touching ranges merge.
        }
        const groups = mergeReadPlan(
            fixed.filter((entry) => Number(entry.size) <= MAX_PAUSED_ITEM_BYTES),
            MAX_PAUSED_ITEM_BYTES,
            ramRanges
        );
        // Like fixed objects, every runtime object gets its own paused limit; only the time limit is shared.
        const deadline = Date.now() + PAUSED_RUNTIME_READ_MS;
        // Memory is frozen while paused: blocks read once (fixed groups first) serve every runtime
        // object, so a pointer word or an object shared by several watches costs one DAP request.
        const cache = [];
        // Groups are independent while paused, so a few go out at once; results keep plan order.
        const blocks = await mapLimited(groups, MAX_PAUSED_PARALLEL_READS, (group) =>
            this._readRange(session, group.address, group.size, guard)
        );
        guard();
        for (const [index, group] of groups.entries()) {
            const data = blocks[index];
            for (const item of group.items) {
                const offset = item.address - group.address;
                const bytes = data.slice(offset, Math.min(data.length, offset + item.size));
                if (bytes.length !== item.size) throw new Error(`DAP partially read ${item.name}`);
                samples.push({ name: item.name, bytes });
            }
            cache.push({ address: group.address, bytes: Buffer.from(data) });
        }
        const { RuntimeObjectReader, runtimeDiagnostic } = require("./runtimeObjectReader");
        for (const item of items.filter((entry) => entry.runtimeLayout)) {
            guard();
            try {
                const reader = new RuntimeObjectReader(
                    item,
                    (address, size) => this._readRange(session, address, size, guard),
                    guard,
                    {
                        bytes: 0,
                        commands: 0,
                        deadline,
                        maxBytes: MAX_PAUSED_ITEM_BYTES,
                        maxReads: MAX_PAUSED_RUNTIME_READS
                    },
                    { frozen: true, cache }
                );
                samples.push({ name: item.name, runtimeTree: await reader.sample() });
            } catch (error) {
                if (!error.code?.startsWith("LIVE_")) throw error;
                samples.push({
                    name: item.name,
                    bytes: null,
                    diagnostic: runtimeDiagnostic(error)
                });
            }
        }
        return samples;
    }

    async readPausedItems(items) {
        const session = this.assertPausedAccess();
        const stopEpoch = this.stopEpoch;
        const epoch = this.epoch;
        const samples = await this.read(items, session, epoch);
        if (session !== this.activeSession || !this.paused || this.stopEpoch !== stopEpoch)
            throw Object.assign(new Error("Target state changed during paused DAP memory read"), {
                code: "TARGET_NOT_PAUSED",
                details: { status: this.agentStatus() }
            });
        return samples;
    }

    // Agent writes may arrive while live sampling is disabled, so no background
    // snapshot exists yet. Prime one from the exact write plan on the paused DAP
    // session before applying the paused write gate (canWritePaused).
    async prepareWriteSnapshot(items) {
        const session = this.assertPausedAccess();
        const epoch = this.epoch;
        const samples = await this.read(items, session, epoch);
        if (session !== this.activeSession || !this.paused || this.epoch !== epoch)
            throw Object.assign(new Error("Target state changed during paused DAP memory read"), {
                code: "TARGET_NOT_PAUSED",
                details: { status: this.agentStatus() }
            });
        this.snapshotReady = true;
        this.snapshotPending = false;
        const dynamic = new Set(items.filter((item) => item.runtimeWrite).map((item) => item.name));
        const fixed = samples.filter((sample) => !dynamic.has(sample.name));
        if (fixed.length) this.onSamples(fixed, this.now());
        this.onStatus(this.status());
        return samples;
    }

    async writeAndVerify(
        items,
        _timeoutMs = 5000,
        preconditions = [],
        expectedStopEpoch = this.stopEpoch,
        sidebarGuard
    ) {
        validateWritePreconditions(preconditions, items);
        const guardedWrite = preconditions.length > 0 || items.some((item) => item.runtimeWrite);
        const progress = { writtenItems: 0, resultUnknown: false };
        if (this.writing || this.peripheralBusy || this.controlInFlight || this.replBusy)
            throw Object.assign(new Error("Another debug operation is in progress"), { code: "DEBUG_CONTROL_BUSY" });
        const session = this.activeSession;
        if (!this.paused || !session || this.capabilities.write !== true)
            throw new Error("The debugger target must be paused and support DAP writeMemory");
        // Reserve before the first await: a second writer or a run-control request arriving while
        // a snapshot read drains must be rejected, not interleaved with this read-modify-write.
        this.writing = true;
        try {
            if (expectedStopEpoch !== this.stopEpoch)
                throw Object.assign(new Error("Dynamic write plan belongs to an old stop generation"), {
                    code: "WRITE_TARGET_CHANGED"
                });
            this._invalidate();
            const waitDeadline = this.now() + 2000;
            while (this.polling && this.canWritePaused && this.now() < waitDeadline)
                await new Promise((resolve) => this.schedule(resolve, 5));
            if (this.polling) throw new Error("A DAP memory read is still in progress; write was not started");
            if (expectedStopEpoch !== this.stopEpoch)
                throw Object.assign(new Error("Target resumed while the write waited for a DAP read"), {
                    code: "WRITE_TARGET_CHANGED"
                });
            if (!this.canWritePaused || session !== this.activeSession)
                throw new Error("Target continued before the DAP write could start");
            this._invalidate();
            return await this._writeAndVerifyPaused(
                items,
                session,
                preconditions,
                progress,
                this.now() + _timeoutMs,
                expectedStopEpoch,
                guardedWrite,
                sidebarGuard
            );
        } catch (error) {
            if (this.intentEnabled && this.paused) this.snapshotPending = true;
            if (error && typeof error === "object") {
                if (guardedWrite || progress.writtenItems > 0 || progress.resultUnknown) error.retryable = false;
                error.details = {
                    ...error.details,
                    ...progress,
                    totalItems: items.length,
                    verified: false,
                    written: progress.writtenItems > 0 ? true : progress.resultUnknown ? null : false
                };
            }
            throw error;
        } finally {
            this.writing = false;
            if (this.refreshAfterWrite) {
                this.refreshAfterWrite = false;
                this.refreshSnapshot();
            } else this._schedule(0);
        }
    }

    async _writeAndVerifyPaused(
        items,
        session,
        preconditions,
        progress,
        deadline,
        expectedStopEpoch,
        guardedWrite,
        sidebarGuard
    ) {
        const epoch = this.epoch;
        let writtenItems = 0;
        const assertCurrent = () => {
            if (guardedWrite && this.now() > deadline)
                throw Object.assign(new Error("Dynamic DAP write exceeded its time budget"), {
                    code: "LIVE_WRITE_BUDGET_EXCEEDED"
                });
            if (
                epoch !== this.epoch ||
                expectedStopEpoch !== this.stopEpoch ||
                session !== this.activeSession ||
                !this.canWritePaused
            )
                throw Object.assign(
                    new Error(
                        guardedWrite
                            ? "Target state changed during dynamic write"
                            : "Target state changed during the DAP write"
                    ),
                    {
                        code: "DEBUG_STATE_CHANGED",
                        details: { written: writtenItems > 0, writtenItems, verified: false }
                    }
                );
        };
        const verify = async () => {
            assertCurrent();
            await verifyWritePreconditions(
                preconditions,
                async (address, size) => {
                    assertCurrent();
                    const bytes = await this._readBlock(session, address, size);
                    assertCurrent();
                    return bytes;
                },
                writtenItems
            );
            assertCurrent();
        };
        await verify();
        const plan = items.map((item) => ({ ...item, size: item.bytes.length }));
        const before = await this.read(plan, session);
        const writes = [];
        for (const item of items) {
            const previous = writes[writes.length - 1];
            if (
                !guardedWrite &&
                previous &&
                Number(previous.address) % 4 === 0 &&
                previous.bytes.length % 4 === 0 &&
                Number(item.address) === Number(previous.address) + previous.bytes.length &&
                item.bytes.length % 4 === 0 &&
                previous.bytes.length + item.bytes.length <= 4096
            ) {
                previous.bytes = Buffer.concat([Buffer.from(previous.bytes), Buffer.from(item.bytes)]);
                previous.name += ", " + item.name;
                previous.itemCount += 1;
            } else writes.push({ ...item, itemCount: 1 });
        }
        const writeBlock = async (address, data, name) => {
            assertSidebarWriteCurrent(sidebarGuard);
            progress.resultUnknown = true;
            const result = unwrapResponse(
                await session.customRequest("writeMemory", {
                    memoryReference: `0x${address.toString(16)}`,
                    offset: 0,
                    data: Buffer.from(data).toString("base64"),
                    allowPartial: false
                })
            );
            if (Number.isFinite(result.bytesWritten) && result.bytesWritten !== data.length)
                throw new Error(`DAP partially wrote ${name}`);
            progress.resultUnknown = false;
        };
        for (const item of writes) {
            await verify();
            assertCurrent();
            const address = Number(item.address);
            const alignedStart = Math.floor(address / 4) * 4;
            const alignedEnd = Math.ceil((address + item.bytes.length) / 4) * 4;
            const bytes = Uint8Array.from(item.bytes);
            if (address === alignedStart && bytes.length === alignedEnd - alignedStart) {
                await writeBlock(alignedStart, bytes, item.name);
                writtenItems += item.itemCount;
                progress.writtenItems = writtenItems;
                continue;
            }
            // Write only the variable's own bytes so DMA or peripheral updates to neighbouring
            // bytes are kept; fall back to an aligned read-modify-write when a narrow access
            // was dropped (some Cortex-M7/AHB-AP byte lanes).
            await writeBlock(address, bytes, item.name);
            progress.resultUnknown = true;
            assertCurrent();
            const alignedBytes = await this._readBlock(session, alignedStart, alignedEnd - alignedStart);
            assertCurrent();
            if (alignedBytes.length !== alignedEnd - alignedStart)
                throw new Error(`DAP could not read back the bytes written to ${item.name}`);
            progress.resultUnknown = false;
            const offset = address - alignedStart;
            if (bytes.every((value, index) => alignedBytes[offset + index] === value)) {
                writtenItems += item.itemCount;
                progress.writtenItems = writtenItems;
                continue;
            }
            if (preconditions.length || item.runtimeWrite) {
                // A wider write could replace a neighboring value changed by DMA or another core.
                progress.resultUnknown = true;
                await verify();
                throw Object.assign(new Error("Dynamic narrow write did not read back; wider writes are unsafe"), {
                    code: "WRITE_VERIFY_FAILED"
                });
            }
            await verify();
            alignedBytes.set(bytes, offset);
            await writeBlock(alignedStart, alignedBytes, item.name);
            writtenItems += item.itemCount;
            progress.writtenItems = writtenItems;
        }
        assertCurrent();
        const after = await this.read(plan, session);
        await verify();
        if (epoch === this.epoch && this.paused) {
            const dynamic = new Set(items.filter((item) => item.runtimeWrite).map((item) => item.name));
            const fixed = after.filter((sample) => !dynamic.has(sample.name));
            // A transaction's raw bytes are only read-back evidence. Resample dynamic paths to
            // publish their resolved addresses and types instead of decoding them as fixed storage.
            this.snapshotReady = true;
            this.snapshotPending = this.intentEnabled && dynamic.size > 0;
            if (fixed.length) this.onSamples(fixed, this.now());
            this.onStatus(this.status());
        }
        return { before, after, halted: true };
    }

    dispose() {
        this._invalidate();
        for (const waiter of this.stateWaiters) {
            this.cancel(waiter.timer);
            waiter.signal?.removeEventListener("abort", waiter.onAbort);
            waiter.reject(
                Object.assign(new Error("Debug session bridge was disposed"), { code: "DEBUG_SESSION_NOT_ACTIVE" })
            );
        }
        this.stateWaiters.clear();
        this.controlInFlight = null;
        this.replRequests.clear();
        this.writeRequests.clear();
        this.allSessions.clear();
        this.sessions.clear();
        for (const context of this.sessionContexts?.values() || []) context.dispose();
        this.sessionContexts?.clear();
    }
}

function arrayThreads(value) {
    return Array.isArray(value) ? value : [];
}

module.exports = {
    DebugSessionBridge,
    SNAPSHOT_INITIAL_DELAY_MS,
    SNAPSHOT_RETRY_DELAYS_MS,
    CONTROL_TIMEOUT_MS,
    mergeReadPlan,
    MAX_PAUSED_GAP_BYTES,
    MAX_PAUSED_ITEM_BYTES,
    MAX_PAUSED_PARALLEL_READS,
    MAX_PAUSED_RUNTIME_READS,
    unwrapResponse
};
