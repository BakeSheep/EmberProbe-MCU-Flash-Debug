"use strict";
const path = require("path");
const {
    isNonHaltingWordWrite,
    runtimeWriteDisabledError,
    WRITE_GUARD,
    assertSidebarWriteCurrent
} = require("../writeAccess");
const elfSymbols = require("../elfSymbols");
const { writeUnavailableKey } = require("../webview/runtime");
const { watchWriteBinding } = require("../webview/sidebar/watchWrites");
const { writeConnectionIdentity } = require("../writeAuthorization");
const { assertBackendSessionCurrent, backendConnectionIdentity, backendError } = require("../backends/contract");
const { createDefaultBackendRouter } = require("../backends");
const { FirmwareRecord } = require("./firmwareRecord");
const agentPlans = require("./agentPlans");
const { assertWriteIdentity } = require("../hardware/probeConnection");
const { CACHE_KEYS } = require("../cacheKeys");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { runtimeWriteRequests, resolveRuntimeWriteTargets, validateRuntimeWritePlan } = require("./runtimeWritePlan");
const { assertSessionElfMatches, sessionPolicyFor } = require("./samplingSessionLauncher");

function sessionTracksTargetEpoch(session) {
    if (!session) return false;
    return sessionPolicyFor(session).tracksTargetEpoch === true || session.capabilities?.tracksTargetEpoch === true;
}

function nativeWriteUnavailable(key, message, code = "BACKEND_UNSUPPORTED") {
    return Object.assign(new Error(message), { code, i18nKey: key, retryable: false });
}

function assertSessionWritePlan(plan, session, debugBridge, managedServer = null, sampling = null) {
    if (!session || session === debugBridge) return;
    const requiresWordOnly =
        sessionPolicyFor(session).requiresAlignedWordWrite === true ||
        session.capabilities?.requiresAlignedWordWrite === true;
    if (
        requiresWordOnly &&
        !session.capabilities?.guardedWrite &&
        (plan.runtimeChecks?.length || plan.items.some((item) => item.runtimeWrite || !isNonHaltingWordWrite(item)))
    )
        throw Object.assign(
            nativeWriteUnavailable(
                session.capabilities?.wordWriteI18nKey || "backend.nativeWordWrites",
                "Variable writes for this backend require aligned 32-bit values at fixed addresses"
            ),
            { stage: "plan" }
        );
    if (session.capabilities?.guardedWrite) {
        const bad = plan.items.find((item) => {
            const len = item.bytes?.length || 0;
            const addr = Number(item.address);
            return ![1, 2, 4].includes(len) || !Number.isInteger(addr) || addr < 0 || addr % len !== 0;
        });
        if (bad) {
            throw Object.assign(
                new Error(
                    `Running guarded write requires naturally aligned 1/2/4-byte scalar items (${bad.requestedName || bad.name} is ${bad.bytes?.length || 0} bytes at 0x${(Number(bad.address) >>> 0).toString(16).toUpperCase()}); pause the target for 64-bit or unaligned writes`
                ),
                { code: "INVALID_WRITE_PLAN", stage: "plan", retryable: false }
            );
        }
    }
    if (managedServer && session === managedServer) {
        if (!session.capabilities?.guardedWrite && !plan.items.every(isNonHaltingWordWrite)) {
            throw Object.assign(runtimeWriteDisabledError(), { stage: "plan" });
        }
        const status = sampling?.status?.();
        const blocked =
            session.capabilities?.write === false ||
            session.ready === false ||
            session.stopped === true ||
            session.pollingFailed === true ||
            (status?.mode === "debug-running-sampling" && !status.canWrite) ||
            (status && status.running && !status.canWrite && status.mode !== "debug-running-waiting");
        if (blocked) {
            throw Object.assign(new Error("Runtime writes are currently blocked by sampling or backpressure state"), {
                code: "RUNTIME_WRITE_DISABLED",
                stage: "plan"
            });
        }
    }
}

const TARGET_CHANGED_WRITE_MESSAGES = {
    notWritten: "The target or session changed before the write. Nothing was written.",
    unverified:
        "The target or session changed during the write. Wrote {written}/{total} values and could not finish read-back verification. Check the current value before retrying.",
    verified: "The write passed read-back verification. The target state or session changed afterward."
};

// A cancelled runtime write must say whether target memory already changed.
/** @param {"notWritten" | "unverified" | "verified"} state @param {{ writtenItems: number, totalItems: number, results?: object[] }} progress */
function targetChangedWriteError(state, { writtenItems, totalItems, results }) {
    const params = { written: writtenItems, total: totalItems };
    const message = TARGET_CHANGED_WRITE_MESSAGES[state].replace(/\{(\w+)\}/g, (_, key) => String(params[key]));
    return Object.assign(new Error(message), {
        code: "DEBUG_STATE_CHANGED",
        retryable: state === "notWritten",
        i18nKey: `sb.writeTargetChanged.${state}`,
        i18nParams: params,
        details: {
            written: writtenItems > 0,
            writtenItems,
            totalItems,
            verified: state === "verified",
            ...(results && { results })
        }
    });
}

function sidebarTargetChanged(message) {
    return Object.assign(new Error(message), {
        code: "WRITE_TARGET_CHANGED",
        retryable: false,
        details: { written: false, writtenItems: 0 }
    });
}

// Variable writes from the sidebar and the Agent: the probe connection a write goes through, firmware and identity
// checks, the plan-bound confirmation grants, and the shared write execution with read-back. host is the
// MainViewProvider.
class WriteExecution {
    /** @param {any} host @param {{ vscode: any, clock?: typeof SYSTEM_CLOCK }} modules Taken from the provider module. */
    constructor(host, { vscode, clock = SYSTEM_CLOCK }) {
        this.host = host;
        this._vscode = vscode;
        this.clock = clock;
        // Sidebar writes run one at a time; _uiLatest maps a variable to its newest queued ticket.
        /** @type {Promise<unknown>} */
        this._uiPromise = Promise.resolve();
        this._uiTicket = 0;
        this._uiLatest = new Map();
        this._uiFailures = new Map();
        this._uiActive = null;
        this._uiContextId = 0;
        this._uiContext = null;
        this._fallbackRouter = null;
    }
    _router() {
        return (
            this.host._backendRouter ||
            (this._fallbackRouter ??= createDefaultBackendRouter(this.host, {
                vscode: this._vscode
            }))
        );
    }
    _sessionBackendId(session) {
        return (
            session?.options?.backendId ||
            session?.backendId ||
            session?.options?.samplingBackend ||
            session?.options?.backend ||
            ""
        );
    }
    // Queues a sidebar write behind the one in flight. A queued value that a newer request for the same variable
    // supersedes is skipped and resolves to null, so releasing a dragged slider does not replay the backlog.
    queueUiWrite(name, value, options = {}) {
        const generation = this.host._samplingConfiguration?.currentGeneration?.();
        const ticket = ++this._uiTicket;
        const context = options.fromWatch ? this.sidebarWriteContext() : null;
        // The OpenOCD transaction runs in a Worker. The flag is shared until its final pre-write check.
        const guard = options.fromWatch ? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)) : null;
        const request = { name, owner: options.owner, seq: options.seq, context, guard };
        const cancelled = () => guard && Atomics.load(guard, 0) === WRITE_GUARD.cancelled;
        this._uiLatest.set(name, request);
        const run = this._uiPromise
            .catch(() => {})
            .then(async () => {
                if (this._uiLatest.get(name) !== request) return null;
                try {
                    if (cancelled()) return null;
                    const failure = this._uiFailures.get(name);
                    if (failure && context === failure.context && ticket <= failure.throughTicket) throw failure.error;
                    this._uiActive = request;
                    return await this.writeUiVariable(name, value, {
                        ...options,
                        context,
                        generation,
                        guard
                    });
                } catch (error) {
                    if (cancelled() && error?.code === "SIDEBAR_WRITE_CANCELLED") return null;
                    // Preserve the error for the newest already-queued value so its UI request can finish.
                    if (!cancelled()) this._uiFailures.set(name, { throughTicket: this._uiTicket, context, error });
                    throw error;
                } finally {
                    if (this._uiActive === request) this._uiActive = null;
                    if (this._uiLatest.get(name) === request) {
                        this._uiLatest.delete(name);
                        this._uiFailures.delete(name);
                    }
                }
            });
        this._uiPromise = run;
        return run;
    }
    cancelUiWrite(name, seq, owner) {
        if (!Number.isSafeInteger(seq)) return;
        for (const request of [this._uiActive, this._uiLatest.get(name)]) {
            if (request?.guard && request.name === name && request.owner === owner && request.seq <= seq)
                Atomics.store(request.guard, 0, WRITE_GUARD.cancelled);
        }
    }
    _managedRuntimeSource() {
        const id = this.host.debugLaunch?.managedServer?.options?.backendId || this._router().activeBackend().id;
        return `debug-running-${id}`;
    }
    assertSessionCurrent(session) {
        if (session === this.host._debugBridge && this.host._debugBridge.replBusy)
            throw Object.assign(new Error("Wait for the GDB console command before writing"), {
                code: "DEBUG_CONTROL_BUSY"
            });
        const physical =
            session === this.host._debugBridge
                ? this.host.debugLaunch.managedServer || this.host._debugBridge.activeSession
                : session;
        if (!physical) throw Object.assign(new Error("No active write session"), { code: "PROBE_SESSION_MISSING" });
        const router = this._router();
        if (typeof router.assertSessionCurrent === "function") {
            router.assertSessionCurrent(physical, {
                probeConnectionService: this.host._probeConnectionService,
                purpose: "write"
            });
        } else {
            const backendId = this._sessionBackendId(physical);
            const registeredBackend = backendId ? router.getBackend?.(backendId) : null;
            assertBackendSessionCurrent(registeredBackend, physical, {
                probeConnectionService: this.host._probeConnectionService,
                purpose: "write"
            });
        }
        assertWriteIdentity(physical.options);
    }
    sessionConnection(session) {
        this.assertSessionCurrent(session);
        const physical = session === this.host._debugBridge ? this.host.debugLaunch.managedServer : session;
        const options = physical?.options;
        const router = this._router();
        const explicitBackendId = this._sessionBackendId(physical);
        const backend = explicitBackendId ? router.getBackend?.(explicitBackendId) : router.activeBackend?.();
        if (explicitBackendId && !backend) {
            throw Object.assign(new Error(`Unknown backend ${explicitBackendId}`), { code: "BACKEND_NOT_FOUND" });
        }
        const usesLegacyIdentity = typeof backend?.writeConnectionIdentity === "function";
        let identity;
        if (options && !usesLegacyIdentity) {
            identity = backendConnectionIdentity(backend, options);
            assertWriteIdentity(identity);
        }
        const externalService =
            router.resolveExternalBackend?.()?.facets?.debug?.service?.() || this.host._externalDebug;
        const dapRequiresStopEpoch = backend?.requiresDapStopEpoch === true;
        if (session === this.host._debugBridge) {
            if (!dapRequiresStopEpoch && options && !this.host.debugLaunch.managedGroup && !externalService?.active)
                return usesLegacyIdentity ? backend.writeConnectionIdentity(options, physical) : identity;
            const active = this.host._debugBridge.activeSession;
            if (!active) this.host._debugBridge.assertUniqueSession();
            const externalBackend = router.findExternalBackendForSession?.(active);
            const requiresStopEpoch =
                dapRequiresStopEpoch ||
                (externalBackend
                    ? externalBackend.facets?.debug?.capabilities?.requiresStopEpoch !== false
                    : active.configuration?.servertype === "external");
            return writeConnectionIdentity({
                kind: "dap",
                selectionIdentity: identity || options?.selectionIdentity,
                sessionId: active.id,
                workspace: active.workspaceFolder?.uri?.fsPath || "",
                ...(requiresStopEpoch ? { stopEpoch: this.host._debugBridge.stopEpoch } : {})
            });
        }
        return usesLegacyIdentity ? backend.writeConnectionIdentity(options, session) : identity;
    }
    activeWriteSession(backend = this._router().activeBackend()) {
        const managed = this.host.debugLaunch.managedServer;
        if (
            managed &&
            this._sessionBackendId(managed) === backend.id &&
            this.host._debugBridge.agentStatus().state === "running"
        )
            return managed;
        if (this.host._sampling.running && this.host._sampling.session) {
            const sample = this.host._sampling.session;
            if (this._sessionBackendId(sample) === backend.id) return sample;
        }
        return null;
    }
    nativeWriteSession() {
        return this.activeWriteSession();
    }
    async prepareConnection({ allowTemporary = true } = {}) {
        this.assertGroupedReadElf();
        if (this.host._debugBridge.activeSession && this.host._debugBridge.agentStatus().state === "paused")
            return this.sessionConnection(this.host._debugBridge);
        const activeBackend = this._router().activeBackend?.() || null;
        const samplingFacet = activeBackend?.facets?.sampling;
        if (samplingFacet?.requiresActiveSessionForWrite === true) {
            const session = this.activeWriteSession(activeBackend);
            if (!session)
                throw nativeWriteUnavailable(
                    samplingFacet.activeWriteMissingKey || "backend.nativeWriteNeedsSampling",
                    `Start ${activeBackend.displayName || activeBackend.id} sampling before writing variables`,
                    "PROBE_SESSION_MISSING"
                );
            if (!session.capabilities?.write)
                throw nativeWriteUnavailable(
                    samplingFacet.writeUnavailableKey || "backend.nativeWriteUnavailable",
                    `The current ${activeBackend.displayName || activeBackend.id} helper does not support variable writes`
                );
            return this.sessionConnection(session);
        }
        if (this.host._sampling.running && this.host._sampling.session)
            return this.sessionConnection(this.host._sampling.session);
        // A managed debug server remains the connection that will execute an
        // Agent write even while the DAP bridge is between stop events and reports
        // canWrite=false. Bind the confirmation to that server instead of preparing
        // a second standalone OpenOCD identity, which would be rejected at execution.
        if (this.host.debugLaunch.managedServer) return this.sessionConnection(this.host._debugBridge);
        if (this.host._debugBridge.canWrite) return this.sessionConnection(this.host._debugBridge);
        if (typeof samplingFacet?.prepareTemporaryWriteConnection === "function") {
            return samplingFacet.prepareTemporaryWriteConnection({ allowTemporary });
        }
        if (!allowTemporary) return null;
        return this.host._agentOps.withProbe(({ session }) => this.sessionConnection(session));
    }
    assertGroupedReadElf() {
        const activeSession = this.host._debugBridge.activeSession;
        const router = this._router();
        const isExternal = router.findExternalBackendForSession
            ? Boolean(router.findExternalBackendForSession(activeSession))
            : activeSession?.configuration?.servertype === "external";
        if (!this.host.debugLaunch.managedGroup && !isExternal) return;
        const session = this.host._debugBridge.assertUniqueSession();
        const selectedElf = this.host._context.workspaceState.get(CACHE_KEYS.elfPath);
        const sessionElf = session.configuration?.executable;
        const normalize = (file) => {
            if (typeof file !== "string" || !file) return "";
            const resolved = path.resolve(
                session.configuration?.cwd || session.workspaceFolder?.uri?.fsPath || ".",
                file
            );
            return process.platform === "win32" ? resolved.toLowerCase() : resolved;
        };
        if (!selectedElf || !sessionElf || normalize(selectedElf) !== normalize(sessionElf))
            throw Object.assign(new Error("Select the active core's ELF before reading or writing sidebar variables"), {
                code: "DEBUG_ELF_SESSION_MISMATCH"
            });
    }
    async quiesceRuntimeRead() {
        this.assertGroupedReadElf();
        const server = this.host.debugLaunch.managedServer;
        if (!server || server.capabilities?.runtimeRead === false) return;
        server.setSamplingEnabled(false);
        const idle = await server.waitForIdle(2000);
        if (!idle) {
            throw Object.assign(new Error("Timed out waiting for the managed OpenOCD runtime read to finish"), {
                code: "LIVE_READ_QUIESCE_TIMEOUT",
                retryable: true
            });
        }
    }
    runtimeContext(session = null) {
        const bridge = this.host._debugBridge;
        const targetEpoch = Number.isSafeInteger(session?.targetEpoch) ? session.targetEpoch : undefined;
        const owner = this._sessionBackendId(session);
        const context = owner
            ? this._router().getBackend?.(owner)?.facets?.sampling?.writeRuntimeContext?.(session)
            : null;
        return bridge?.activeSession || targetEpoch !== undefined
            ? {
                  sessionId: bridge?.activeSession?.id || context?.sessionId || null,
                  stopEpoch: bridge?.activeSession ? bridge.stopEpoch : null,
                  ...(targetEpoch !== undefined ? { targetEpoch } : {}),
                  ...(context?.targetIdentity ? { targetIdentity: context.targetIdentity } : {})
              }
            : null;
    }
    sidebarWriteContext() {
        const bridge = this.host._debugBridge;
        const sampleSession = this.host._sampling;
        const session =
            bridge?.paused && bridge.activeSession
                ? bridge
                : this.host.debugLaunch?.managedServer || sampleSession?.session;
        if (!session || sampleSession?.closing || sampleSession?.exitUnconfirmed) {
            this._uiContext = null;
        } else {
            const target = this.runtimeContext(session);
            const signature = JSON.stringify([target, this.host._elfService?.generation]);
            if (this._uiContext?.session !== session || this._uiContext.signature !== signature)
                this._uiContext = { id: ++this._uiContextId, session, signature, target };
        }
        if (this._uiActive?.guard && this._uiActive.context !== this._uiContext)
            Atomics.compareExchange(this._uiActive.guard, 0, 0, WRITE_GUARD.targetChanged);
        return this._uiContext;
    }
    async preparePlan(values, selectedSession = null, onResolved = null, probeOptions = {}) {
        await this.host._elfView.prepareLayouts(values);
        const elfResult = this.host.readElfSymbols();
        if (selectedSession) this.assertNativeSessionElf(selectedSession, elfResult);
        const requests = runtimeWriteRequests(values, elfResult);
        if (!requests.length) {
            const plan = agentPlans.writePlan(values, () => this.host.readElfSymbols());
            return onResolved ? onResolved(plan, null) : plan;
        }
        const dynamicNames = new Set(requests.map((req) => req.requestedName));
        const staticValues = (Array.isArray(values) ? values : []).filter(
            (item) => !dynamicNames.has(String(item?.name || "").trim())
        );
        if (staticValues.length) agentPlans.writePlan(staticValues, () => elfResult);
        this.assertGroupedReadElf();
        try {
            const offline = await resolveRuntimeWriteTargets(
                requests,
                elfResult,
                async () => {
                    throw Object.assign(new Error("Runtime memory read required"), { code: "NEEDS_RUNTIME_READ" });
                },
                () => {},
                this.clock
            );
            if (!offline.checks.length) {
                const plan = agentPlans.writePlan(values, () => this.host.readElfSymbols(), offline.targets);
                return onResolved ? onResolved(plan, null) : plan;
            }
        } catch (error) {
            if (error?.code !== "NEEDS_RUNTIME_READ") throw error;
        }
        const resolve = async (session, source = null) => {
            this.assertNativeSessionElf(session, elfResult);
            const connection = this.sessionConnection(session);
            const runtimeContext = this.runtimeContext(session);
            const guard = () => {
                this.assertGroupedReadElf();
                if (this.host.readElfSymbols().elf.sha256 !== elfResult.elf.sha256)
                    throw Object.assign(new Error("ELF changed during dynamic write planning"), {
                        code: "ELF_CHANGED"
                    });
                if (
                    JSON.stringify(this.sessionConnection(session)) !== JSON.stringify(connection) ||
                    JSON.stringify(this.runtimeContext(session)) !== JSON.stringify(runtimeContext)
                )
                    throw Object.assign(new Error("Session changed during dynamic write planning"), {
                        code: "WRITE_TARGET_CHANGED",
                        details: { written: false, writtenItems: 0, verified: false }
                    });
            };
            const read = async (address, size) => {
                guard();
                const items = [{ name: "dynamic-write-descriptor", address, size }];
                if (
                    sessionPolicyFor(session).usesDescriptorRead === true &&
                    typeof session.readDescriptor === "function"
                ) {
                    const bytes = await session.readDescriptor(address, size);
                    guard();
                    return Buffer.from(bytes);
                }
                const samples =
                    session === this.host._debugBridge
                        ? await session.readPausedItems(items)
                        : await session.readOnce(items);
                guard();
                return samples[0]?.bytes;
            };
            const { targets, checks } = await resolveRuntimeWriteTargets(requests, elfResult, read, guard, this.clock);
            const plan = validateRuntimeWritePlan(
                Object.assign(
                    agentPlans.writePlan(values, () => this.host.readElfSymbols(), targets),
                    {
                        connection,
                        runtimeChecks: checks,
                        runtimeContext
                    }
                )
            );
            return onResolved ? onResolved(plan, { session, source }) : plan;
        };
        if (selectedSession) return resolve(selectedSession);
        if (this.host._debugBridge.agentStatus().state === "paused")
            return resolve(this.host._debugBridge, "debug-dap");
        if (this.host.debugLaunch.managedServer && this.host._debugBridge.agentStatus().state === "running") {
            if (this.host.debugLaunch.managedServer.capabilities?.write === false) throw runtimeWriteDisabledError();
            if (this.host.debugLaunch.managedServer.capabilities?.runtimeRead === false)
                throw Object.assign(new Error("Pause the selected core before reading multicore memory"), {
                    code: "DEBUG_RUNTIME_READ_UNSUPPORTED"
                });
            return resolve(this.host.debugLaunch.managedServer, this._managedRuntimeSource());
        }
        if (this.host._sampling.running && this.host._sampling.session)
            return resolve(this.host._sampling.session, "active-sampling");
        return this.host._agentOps.withProbe(({ session, source }) => resolve(session, source), probeOptions);
    }
    assertNativeSessionElf(session, elfResult) {
        const physical = session === this.host._debugBridge ? this.host.debugLaunch.managedServer : session;
        assertSessionElfMatches(physical, elfResult.elf);
    }

    // Parses a write request: only scalar symbols and single scalar leaf paths of composites are allowed, and the
    // target address must lie in a writable ELF section (SHF_ALLOC|SHF_WRITE, i.e. .data/.bss), so flash and peripheral
    // registers are never written by mistake.
    // Core of a write inside a session: read before, write, read back and verify. Shared by agent and sidebar UI
    // writes.
    async execute(session, source, plan) {
        if (session?.capabilities?.write === false || typeof session?.writeAndVerify !== "function")
            throw backendError("BACKEND_UNSUPPORTED", "The selected session does not support variable writes");
        const connection = this.sessionConnection(session);
        if (!plan.connection || JSON.stringify(connection) !== JSON.stringify(writeConnectionIdentity(plan.connection)))
            throw Object.assign(new Error("The active connection changed after write confirmation"), {
                code: "WRITE_CONNECTION_CHANGED",
                details: { expected: plan.connection, actual: connection }
            });
        const { elfResult, items } = plan;
        assertSessionWritePlan(
            plan,
            session,
            this.host._debugBridge,
            this.host.debugLaunch.managedServer,
            this.host._sampling
        );
        this.assertNativeSessionElf(session, elfResult);
        if (plan.runtimeChecks) validateRuntimeWritePlan(plan);
        const contextChanged = () =>
            (plan.runtimeChecks || plan.runtimeContext) &&
            JSON.stringify(this.runtimeContext(session)) !== JSON.stringify(plan.runtimeContext);
        if (contextChanged() || (plan.runtimeChecks && this.host.readElfSymbols().elf.sha256 !== elfResult.elf.sha256))
            throw Object.assign(new Error("Write plan belongs to an old ELF or target state"), {
                code: "WRITE_TARGET_CHANGED",
                details: { written: false, writtenItems: 0 }
            });
        const runtimeWrite = session === this.host.debugLaunch.managedServer;
        const debugSession = runtimeWrite ? this.host._debugBridge.activeSession : null;
        const stopEpoch = runtimeWrite ? this.host._debugBridge.stopEpoch : null;
        if (runtimeWrite) {
            if (this.host._samplingCoordinator?.backpressured)
                throw Object.assign(new Error("Runtime writes are disabled during archive backpressure"), {
                    code: "RUNTIME_WRITE_DISABLED"
                });
            this.assertGroupedReadElf();
            this.host._sampling.runtimeRamPlan(
                items
                    .filter((item) => !item.runtimeWrite)
                    .map(({ name, address, bytes }) => ({ name, address, size: bytes.length })),
                true
            );
        }
        let transaction;
        try {
            transaction = await session.writeAndVerify(
                items.map(({ name, address, bytes, runtimeWrite }) => ({
                    name,
                    address,
                    bytes,
                    ...(runtimeWrite ? { runtimeWrite: true } : {})
                })),
                5000,
                plan.runtimeChecks || [],
                session === this.host._debugBridge
                    ? (plan.runtimeContext?.stopEpoch ?? plan.connection.stopEpoch)
                    : plan.runtimeContext?.targetEpoch,
                plan.sidebarGuard
            );
        } catch (error) {
            if (Array.isArray(error?.details?.results)) {
                error.details.results = error.details.results.map((item, index) => ({
                    ...item,
                    name: items[index]?.requestedName || item.name
                }));
            }
            if (error?.code !== "LIVE_READ_CANCELLED") throw error;
            if (error.details?.resultUnknown && (plan.runtimeChecks || items.some((item) => item.runtimeWrite))) {
                error.code = "DEBUG_STATE_CHANGED";
                error.retryable = false;
                throw error;
            }
            const writtenItems = Number(error.details?.writtenItems) || 0;
            throw targetChangedWriteError(writtenItems ? "unverified" : "notWritten", {
                writtenItems,
                totalItems: items.length
            });
        }
        let dynamicChanged = false;
        if (plan.runtimeChecks || plan.runtimeContext) {
            try {
                dynamicChanged =
                    contextChanged() ||
                    (plan.runtimeChecks && this.host.readElfSymbols().elf.sha256 !== elfResult.elf.sha256) ||
                    (plan.sidebarContext && this.sidebarWriteContext() !== plan.sidebarContext);
            } catch {
                dynamicChanged = true;
            }
        }
        const targetChanged =
            dynamicChanged ||
            (runtimeWrite &&
                (session !== this.host.debugLaunch.managedServer ||
                    debugSession !== this.host._debugBridge.activeSession ||
                    stopEpoch !== this.host._debugBridge.stopEpoch ||
                    this.host._debugBridge.agentStatus().state !== "running"));
        const halted = transaction.halted === true;
        const before = new Map(transaction.before.map((s) => [s.name, s]));
        const after = new Map(transaction.after.map((s) => [s.name, s]));
        const results = items.map((i) => {
            const prev = before.get(i.name);
            const post = after.get(i.name);
            const verified =
                !!post?.bytes && post.bytes.length >= i.bytes.length && i.bytes.every((b, k) => post.bytes[k] === b);
            return {
                name: i.requestedName,
                resolvedName: i.name,
                address: `0x${i.address.toString(16).toUpperCase()}`,
                type: i.type,
                previous: prev?.bytes ? elfSymbols.decodeValue(prev.bytes, i.type) : null,
                previousText: prev?.bytes ? elfSymbols.decodeValueText(prev.bytes, i.type) : null,
                written: i.value,
                writtenText: i.valueText,
                readBack: post?.bytes ? elfSymbols.decodeValue(post.bytes, i.type) : null,
                readBackText: post?.bytes ? elfSymbols.decodeValueText(post.bytes, i.type) : null,
                verified,
                ...(!post?.bytes && { readBackError: post?.diagnostic?.message || "no read-back data" })
            };
        });
        // The transaction finished, but its results belong to a target state that no longer exists.
        if (targetChanged)
            throw targetChangedWriteError(results.every((r) => r.verified) ? "verified" : "unverified", {
                writtenItems: items.length,
                totalItems: items.length,
                results
            });
        const unreadable = results.filter((r) => r.readBackError);
        if (unreadable.length) {
            const msg = unreadable
                .map(
                    (r) =>
                        `${this.host._variableDisplayName({ name: r.resolvedName || r.name }, elfResult.symbols)}: ${r.readBackError}`
                )
                .join("; ");
            throw Object.assign(new Error(`The value was written, but reading it back failed: ${msg}`), {
                code: "WRITE_READBACK_FAILED",
                stage: "verify",
                retryable: false,
                i18nKey: "sb.writeReadBackFailed",
                i18nParams: { msg },
                details: {
                    results,
                    targetHaltedDuringWrite: halted,
                    written: true,
                    writtenItems: items.length,
                    totalItems: items.length,
                    verified: false
                }
            });
        }
        if (results.some((r) => !r.verified)) {
            throw Object.assign(
                new Error(
                    halted
                        ? "Write verification failed while the target was halted: the value read back does not match (check RAM accessibility, MPU/cache configuration, and debug transport)"
                        : "Write verification failed: the value read back differs; the running firmware may have modified it right after the write"
                ),
                {
                    code: "WRITE_VERIFY_FAILED",
                    stage: "verify",
                    retryable: false,
                    i18nKey: halted ? "sb.writeVerifyFailedHalted" : "sb.writeVerifyFailedRunning",
                    details: {
                        results,
                        targetHaltedDuringWrite: halted,
                        alignedWordWrites: items.every(isNonHaltingWordWrite),
                        written: true,
                        writtenItems: items.length,
                        totalItems: items.length,
                        verified: false
                    }
                }
            );
        }
        return { source, elf: elfResult.elf, results, halted };
    }
    // High-risk operation: the first call returns a chat confirmation request whose one-time ID binds the ELF, address,
    // type and value. The user may authorize just this.host write or remember the authorization for this.host workspace after the
    // first successful write.
    async writeAgentVariables(params) {
        // "false" or 0 must never be read as a request to remember write permission.
        if (params.remember !== undefined && typeof params.remember !== "boolean")
            throw Object.assign(new Error("remember must be a boolean"), {
                code: "INVALID_PARAMS",
                stage: "validation"
            });
        const generation = this.host._samplingConfiguration?.currentGeneration?.();
        const bridge = this.host._debugBridge;
        const paused = bridge?.activeSession && bridge.agentStatus().state === "paused";
        const router = this._router();
        const externalDap =
            paused &&
            (router.findExternalBackendForSession
                ? Boolean(router.findExternalBackendForSession(bridge.activeSession))
                : bridge.activeSession?.configuration?.servertype === "external");
        const assertGeneration = () => {
            if (generation !== undefined)
                this.host._samplingConfiguration.assertGeneration(generation, externalDap ? "" : "variables");
        };
        const activeBackend = this._router().activeBackend?.() || null;
        const requiresActive = !paused && activeBackend?.facets?.sampling?.requiresActiveSessionForWrite === true;
        const activeConnection = requiresActive ? await this.prepareConnection() : null;
        const activeSession = requiresActive ? this.activeWriteSession(activeBackend) : null;
        const probeOptions = { confirmationId: params.confirmationId, holdWriteConfirmation: true, requireWrite: true };
        return this.preparePlan(
            params.values,
            activeSession,
            async (plan, active) => {
                assertGeneration();
                if (activeSession) {
                    plan.connection ||= activeConnection;
                    return this._performAgentWrite(
                        params,
                        plan,
                        { session: activeSession, source: activeBackend.id },
                        assertGeneration
                    );
                }
                const debugState = bridge.agentStatus().state;
                const managed = this.host.debugLaunch.managedServer;
                const sampling = this.host._sampling;
                const execute = (selection) => this._performAgentWrite(params, plan, selection, assertGeneration);
                if (debugState === "paused") return execute({ session: bridge, source: "debug-dap" });
                if (managed && debugState === "running") {
                    if (managed.capabilities?.write === false) throw runtimeWriteDisabledError();
                    return execute({ session: managed, source: this._managedRuntimeSource() });
                }
                if (active?.session) return execute(active);
                if (sampling.running && sampling.session)
                    return execute({ session: sampling.session, source: "active-sampling" });
                const hint = await this.prepareConnection();
                if (router.isOverlayWriteIdentity?.(hint))
                    return this.host._agentOps.withProbe(execute, { ...probeOptions, deferStart: true });
                plan.connection = hint;
                return execute({});
            },
            probeOptions
        );
    }

    async _performAgentWrite(params, plan, { session = null, source = null, ensureStarted = null }, assertGeneration) {
        assertGeneration();
        if (sessionTracksTargetEpoch(session)) plan.runtimeContext ??= this.runtimeContext(session);
        plan.connection ||= this.sessionConnection(session);
        assertSessionWritePlan(
            plan,
            session,
            this.host._debugBridge,
            this.host.debugLaunch.managedServer,
            this.host._sampling
        );
        if (
            session !== this.host._debugBridge &&
            !session?.capabilities?.noWriteHaltRisk &&
            !session?.capabilities?.guardedWrite &&
            !plan.items.every(isNonHaltingWordWrite)
        ) {
            plan.haltRequired = true;
        }
        if (session) this.assertNativeSessionElf(session, plan.elfResult);
        const consistency = this.firmwareConsistency(plan.elfResult);
        let authorization;
        try {
            authorization = this.host._writeAuthorization.authorize(plan, {
                confirmationId: params.confirmationId,
                remember: params.remember,
                allowTrusted:
                    consistency.firmwareConsistency.scope === "runtime"
                        ? consistency.firmwareConsistency.status === "match"
                        : consistency.firmwareConsistency.status !== "mismatch"
            });
        } catch (error) {
            if (error && typeof error === "object" && !error.stage) error.stage = "authorize";
            throw error;
        }
        if (!authorization.authorized) return { ...authorization.response, ...consistency };
        const run = async (selected, selectedSource, start) => {
            try {
                await start?.();
                if (selected === this.host._debugBridge && !selected.canWritePaused)
                    await selected.prepareWriteSnapshot(plan.items);
                assertGeneration();
                return await this.execute(selected, selectedSource, plan);
            } catch (error) {
                if (error && typeof error === "object" && !error.stage) error.stage = "execute";
                throw error;
            }
        };
        const result = session
            ? await run(session, source, ensureStarted)
            : await this.host._agentOps.withProbe(
                  (active) => run(active.session, active.source, active.ensureStarted),
                  { allowPausedDebugRead: true }
              );
        return { ...result, ...consistency, permission: await this.permissionGrant(authorization, plan) };
    }
    firmwareConsistency(elfResult) {
        const record = this.host._firmwareRecord || new FirmwareRecord(null);
        const sessionId = this.host._debugBridge?.activeSession?.id;
        const firmwareConsistency = record.check(elfResult?.elf, sessionId);
        const warning = record.warning(elfResult?.elf, sessionId);
        return { firmwareConsistency, ...(warning ? { warnings: [warning] } : {}) };
    }
    async permissionGrant(authorization, plan) {
        if (!authorization.remember)
            return { mode: authorization.mode, trusted: this.host._writeAuthorization.isTrusted(plan) };
        try {
            return {
                mode: "workspace",
                ...(await this.host._writeAuthorization.trustWorkspace(plan)),
                remembered: true
            };
        } catch (error) {
            return { mode: "once", trusted: false, remembered: false, warning: error.message };
        }
    }
    // Sidebar write list: the user acts directly in the UI, without WriteAuthorization confirmation, but every safety
    // check of agentPlans.writePlan still applies (known DWARF type, target address inside writable .data/.bss). Writes are
    // only allowed while live sampling runs and reuse its Tcl session. A rebuilt but unflashed ELF moves RAM addresses,
    // and read-back verification reads the same wrong address, so one explicit choice per ELF digest is required before
    // UI writes proceed.
    async _confirmUiFirmware(requestedAt) {
        let elf;
        try {
            elf = this.host.readElfSymbols().elf;
        } catch {
            return; // The write plan reports the ELF error itself.
        }
        const { firmwareConsistency } = this.firmwareConsistency({ elf });
        if (firmwareConsistency.status !== "mismatch" || this.host._uiFirmwareMismatchAck === elf.sha256) return;
        const declined = () =>
            Object.assign(new Error(this.host._t("sb.writeFirmwareMismatchDeclined")), {
                code: "ELF_TARGET_MISMATCH",
                i18nKey: "sb.writeFirmwareMismatchDeclined",
                details: firmwareConsistency
            });
        // Writes queued (e.g. by a slider drag) while the user was declining are not re-prompted.
        const last = this.host._uiFirmwareMismatchDeclined;
        if (last?.sha256 === elf.sha256 && requestedAt <= last.at) throw declined();
        const anyway = this.host._t("sb.writeFirmwareMismatchAnyway");
        const choice = await this._vscode.window.showWarningMessage(
            this.host._t("sb.writeFirmwareMismatch"),
            { modal: true },
            anyway
        );
        if (choice === anyway) {
            this.host._uiFirmwareMismatchAck = elf.sha256;
            return;
        }
        this.host._uiFirmwareMismatchDeclined = { sha256: elf.sha256, at: Date.now() };
        throw declined();
    }
    assertUiWatch(name, options) {
        if (!options.fromWatch) return;
        const watched = this.host._watchLists.read(CACHE_KEYS.sidebarWatchList);
        if (
            !watched.some(
                (item) =>
                    item.name === name ||
                    (name.startsWith(item.name) && /^(?:[.[]|->)/.test(name.slice(item.name.length)))
            )
        )
            throw Object.assign(new Error(this.host._t("sb.writeWatchRequired")), { i18nKey: "sb.writeWatchRequired" });
    }
    async writeUiVariable(name, value, options = {}) {
        try {
            return await this._writeUiVariable(name, value, options);
        } catch (error) {
            if (options.fromWatch) this.host._debugBridge?.resamplePaused?.();
            throw error;
        }
    }
    async _writeUiVariable(name, value, options = {}) {
        if (this.host._sampling.closing || this.host._sampling.exitUnconfirmed)
            throw Object.assign(new Error("The previous probe connection has not closed"), {
                code: "PROBE_EXIT_UNCONFIRMED"
            });
        this.assertUiWatch(name, options);
        const expected = options.fromWatch ? watchWriteBinding(options.binding) : null;
        const context = options.fromWatch ? (options.context ?? this.sidebarWriteContext()) : null;
        const assertContext = () => {
            if (options.generation !== undefined)
                this.host._samplingConfiguration.assertGeneration(options.generation, "variables");
            assertSidebarWriteCurrent(options.guard);
            if (
                options.fromWatch &&
                (!expected || !context || context.id !== options.writeContext || this.sidebarWriteContext() !== context)
            )
                throw sidebarTargetChanged("The write card belongs to a different target or sample context");
        };
        assertContext();
        await this._confirmUiFirmware(options.requestedAt ?? Date.now());
        assertContext();
        const status = this.host._sampling.status();
        const dapSession = status.canWrite && this.host._debugBridge.canWrite ? this.host._debugBridge : null;
        const runtimeSession =
            status.canWrite && status.mode === "debug-running-sampling" ? this.host.debugLaunch.managedServer : null;
        const session =
            dapSession ||
            runtimeSession ||
            (status.canWrite && this.host._sampling.running ? this.host._sampling.session : null);
        if (!session) {
            const key = writeUnavailableKey(status) || "sb.writeUnavailable";
            throw Object.assign(new Error(this.host._t(key)), { i18nKey: key });
        }
        const samplingTarget = sessionTracksTargetEpoch(session) ? this.runtimeContext(session) : null;
        const values = [{ name, value }];
        let plan;
        if (options.fromWatch) {
            if (context.session !== session) throw sidebarTargetChanged("The write session changed before planning");
            try {
                plan = await this.preparePlan(values, session);
            } catch (error) {
                assertContext();
                if (
                    ["WRITE_TARGET_CHANGED", "LIVE_READ_CANCELLED", "DEBUG_STATE_CHANGED", "ELF_CHANGED"].includes(
                        error?.code
                    )
                )
                    throw sidebarTargetChanged(error.message);
                throw error;
            }
            assertContext();
            const actual = watchWriteBinding(plan.items[0]);
            if (!actual || JSON.stringify(actual) !== JSON.stringify(expected))
                throw sidebarTargetChanged("The variable no longer matches the write card's address or type");
            plan.runtimeChecks ||= [];
            plan.runtimeContext = context.target;
            plan.sidebarContext = context;
            plan.sidebarGuard = options.guard;
        } else {
            await this.host._elfView.prepareLayouts(values);
            plan = agentPlans.writePlan(values, () => this.host.readElfSymbols());
            if (samplingTarget) plan.runtimeContext = samplingTarget;
        }
        this.assertUiWatch(name, options);
        const currentStatus = this.host._sampling.status();
        if (!currentStatus.canWrite) {
            const key = writeUnavailableKey(currentStatus) || "sb.writeUnavailable";
            throw Object.assign(new Error(this.host._t(key)), { i18nKey: key });
        }
        // The ELF may have been replaced while the mismatch prompt was open.
        if (
            this.firmwareConsistency(plan.elfResult).firmwareConsistency.status === "mismatch" &&
            this.host._uiFirmwareMismatchAck !== plan.elfResult.elf.sha256
        )
            throw Object.assign(new Error(this.host._t("sb.writeFirmwareMismatchDeclined")), {
                code: "ELF_TARGET_MISMATCH",
                i18nKey: "sb.writeFirmwareMismatchDeclined"
            });
        if (
            !currentStatus.haltWrite &&
            !currentStatus.guardedWrite &&
            sessionPolicyFor(session).requiresAlignedWordWrite !== true &&
            !plan.items.every(isNonHaltingWordWrite)
        )
            throw runtimeWriteDisabledError();
        plan.connection = this.sessionConnection(session);
        // UI writes are already serialized and the bridge rejects concurrent DAP operations itself;
        // posting a "writing" status here would disable the write controls mid-drag.
        return await this.execute(
            session,
            dapSession ? "debug-dap" : runtimeSession ? this._managedRuntimeSource() : "active-sampling",
            plan
        );
    }
    async agentPermission(params) {
        const action = String(params?.action || "status");
        if (action === "status") {
            try {
                await this.host._elfService.ready();
                const elfResult = this.host.readElfSymbols();
                let connection = await this.prepareConnection({ allowTemporary: false });
                if (
                    this._router().isOverlayWriteIdentity?.(connection) &&
                    this.host._sampling.running &&
                    this.host._sampling.session &&
                    !this.host._sampling.session.stopped
                ) {
                    connection = this.sessionConnection(this.host._sampling.session);
                }
                return this.host._writeAuthorization.status({
                    elfResult,
                    connection
                });
            } catch {
                return this.host._writeAuthorization.status();
            }
        }
        if (action === "reset") {
            const result = await this.host._writeAuthorization.reset();
            await this.host._agentOps?.cancelPendingWrite();
            return result;
        }
        throw Object.assign(new Error(`Unsupported write permission action: ${action}`), {
            code: "INVALID_PERMISSION_ACTION"
        });
    }
}

module.exports = { WriteExecution };
