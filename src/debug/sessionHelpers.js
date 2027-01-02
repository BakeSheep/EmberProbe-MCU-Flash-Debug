"use strict";

const { quote } = require("./mi");
const { debugError } = require("./errors");

function threadList(result) {
    return Array.isArray(result?.threads) ? result.threads : [];
}

async function interruptWithFallback(session, primaryTimeoutMs = 3500) {
    if (!session.running) return;
    const clock = session.clock;
    const epoch = session.executionEpoch;
    let waiter;
    let timer;
    const stopped = new Promise((resolve, reject) => {
        waiter = { resolve, reject };
        session.stopWaiters.add(waiter);
        timer = clock.schedule(
            () => reject(debugError("stopTimeout", "Timed out waiting for target to stop")),
            primaryTimeoutMs
        );
    });
    try {
        await Promise.all([stopped, session.mi.command("-exec-interrupt --all")]);
        return;
    } catch (primaryError) {
        if (session.executionEpoch !== epoch || !session.running || session.ended) return;
        // Fallback: send OS SIGINT to GDB and reconcile stopped state via -thread-info.
        try {
            session.mi.process?.kill?.("SIGINT");
        } catch {
            // Process may not support SIGINT on all platforms/stubs.
        }
        try {
            const info = await session.mi.command("-thread-info", 1500);
            if (session.executionEpoch !== epoch || !session.running || session.ended) return;
            const threads = threadList(info);
            if (threads.length && threads.every((thread) => thread.state === "stopped")) {
                session.onRecord({
                    kind: "*",
                    class: "stopped",
                    data: { reason: "pause", "thread-id": info["current-thread-id"] || threads[0].id }
                });
                session.fallbackStop = true;
                return;
            }
        } catch {
            // Fall through to report the primary timeout error.
        }
        if (session.executionEpoch === epoch && session.running && !session.ended) throw primaryError;
    } finally {
        clock.cancel(timer);
        session.stopWaiters.delete(waiter);
    }
}

async function probeAttachResumeOnStop(session) {
    try {
        const output = await session.captureConsole(async () => {
            await session.mi.command(`-interpreter-exec console ${quote("monitor [target current] curstate")}`);
        });
        return /\brunning\b/i.test(String(output || ""));
    } catch {
        return false;
    }
}

async function closeManaged(session, args) {
    if (
        !session.ready ||
        session.config.servertype === "external" ||
        session.config.__emberprobeNativeDebug ||
        session.config.serverGroup
    )
        return;
    const watchpointNumbers = Array.isArray(session.disconnectWatchpointNumbers)
        ? [...session.disconnectWatchpointNumbers]
        : [];
    for (const store of [session.dataBreakpoints?.native, session.dataBreakpoints?.sidebar]) {
        if (!store?.owned) continue;
        for (const number of store.owned.keys()) {
            if (!watchpointNumbers.includes(number)) watchpointNumbers.push(number);
        }
    }
    const hasBreakpoints =
        [...session.breakpoints.values()].some((group) => group.size > 0) || watchpointNumbers.length > 0;
    session.managedCleanup = true;
    try {
        if (session.running && hasBreakpoints) {
            try {
                await interruptWithFallback(session, 1500);
            } catch {
                // Best-effort interrupt before clearing hardware breakpoints.
            }
        }
        if (!session.running) {
            const numbers = [];
            for (const group of session.breakpoints.values()) {
                for (const item of group.values()) if (item?.number) numbers.push(item.number);
            }
            for (const number of watchpointNumbers) {
                if (!numbers.includes(number)) numbers.push(number);
            }
            if (numbers.length) {
                try {
                    await session.mi.command(`-break-delete ${numbers.join(" ")}`, 2000);
                } catch {
                    // Ignore cleanup failure when GDB/OpenOCD is already tearing down.
                }
            }
            if (session.resumeOnStop && args?.suspendDebuggee !== true) {
                try {
                    await session.mi.command(`-interpreter-exec console ${quote("monitor resume")}`, 2000);
                } catch {
                    // Ignore resume failure on disconnect.
                }
            }
        }
    } finally {
        session.managedCleanup = false;
    }
}

function listAdapterBreakpoints(session) {
    const source = [];
    const functions = [];
    for (const [key, group] of session.breakpoints.entries()) {
        for (const [identity, item] of group.entries()) {
            let target = null;
            let condition = "";
            try {
                [target, condition] = JSON.parse(identity);
            } catch {
                continue;
            }
            const entry = {
                id: item.dap?.id,
                verified: item.dap?.verified === true,
                enabled: item.enabled !== "n",
                ...(item.dap?.line ? { line: item.dap.line } : {}),
                ...(item.dap?.message ? { message: item.dap.message } : {}),
                ...(condition ? { condition } : {})
            };
            if (key === "functions") functions.push({ ...entry, function: target });
            else source.push({ ...entry, file: key, requestedLine: target });
        }
    }
    return { source, functions };
}

async function withHoverNoCall(session, fn) {
    if (!session.mayCallFunctionsDirty) return fn();
    let restore = false;
    try {
        const setting = await session.mi.command("-gdb-show may-call-functions");
        if (setting?.value === "on") {
            await session.mi.command("-gdb-set may-call-functions off");
            restore = true;
        } else if (setting?.value === "off") {
            session.mayCallFunctionsDirty = false;
        }
    } catch {
        // Test stubs or older GDB builds without may-call-functions keep existing behavior.
        session.mayCallFunctionsDirty = false;
    }
    try {
        return await fn();
    } finally {
        if (restore) {
            try {
                await session.mi.command("-gdb-set may-call-functions on");
            } catch {
                // Ignore restore errors if session stopped.
            }
        }
    }
}

// GDB may reject operator[] at var-create or first value lookup. Reuse the
// verified container layout and the same stop, frame and traversal budget.
async function indexedHover(session, expression, frame, context, error) {
    const match = /^([a-zA-Z_][\w:]*|'[^']+')((?:\[(?:0|[1-9]\d*)\]){1,8})$/.exec(expression);
    if (!match || !/may-call-functions|cannot call functions|operator\[\]|inlined/i.test(error.message)) throw error;
    const store = session.variableStore;
    if (context) store.check(context.generation);
    const item = await session.createVariable(match[1], frame);
    const root = store.nodes.get(item.name);
    context ||= store.stl.context(root.frame);
    let node = root;
    try {
        await store.stl.prepare(node, context);
        for (const digits of match[2].match(/\d+/g)) {
            const index = Number(digits);
            if (!["array", "vector"].includes(node?.stl?.kind)) throw error;
            if (!Number.isSafeInteger(index) || index >= node.stl.count)
                throw Object.assign(new Error("Container index is out of range"), { code: "DEBUG_EVALUATION_FAILED" });
            node = (await store.stl.expand(node, index, 1, context)).nodes[0];
        }
        if (!node || node.unavailable) throw error;
        await store.metadata(node, context);
        node.expression = expression;
        return node;
    } catch (failure) {
        const names = [item.name];
        for (const child of store.nodes.values())
            if (child.root === root && child.ownsVariable) names.push(child.item.name);
        store.dropChildren(root);
        store.nodes.delete(item.name);
        for (const name of names) session.varObjects.delete(name);
        session.scheduleVariableCleanup(names);
        throw failure;
    }
}

async function resolveEmptyEvaluation(session, node, expression) {
    if (
        !node ||
        node.stl ||
        Number(node.item.numchild) > 0 ||
        node.item.dynamic === "1" ||
        (node.item.value !== "" && node.item.value !== undefined)
    )
        return true;
    const context =
        session.threadAware && node.frame ? `--thread ${node.frame.thread} --frame ${node.frame.level} ` : "";
    try {
        const probed = await session.mi.command(`-data-evaluate-expression ${context}${quote(expression)}`);
        if (probed?.value !== undefined && probed.value !== "") {
            node.item.value = probed.value;
            return true;
        }
        return true;
    } catch (error) {
        const msg = String(error?.message || error);
        if (node.item.name) {
            session.varObjects.delete(node.item.name);
            session.variableStore.nodes.delete(node.item.name);
            session.scheduleVariableCleanup([node.item.name]);
        }
        throw Object.assign(new Error(msg || "Expression evaluation failed"), { code: "DEBUG_EVALUATION_FAILED" });
    }
}

async function applyBreakpoints(session, args, functions) {
    if (!session.ready) throw debugError("notInitialized", "Debugger is not initialized");
    const source = args.source?.path;
    if (!functions && !source) throw debugError("sourceRequired", "A source path is required");
    const key = functions ? "functions" : source;
    const old = session.breakpoints.get(key) || new Map();
    const updated = new Map();
    const results = [];
    const resume = session.running;
    const requested = args.breakpoints || [];
    const wanted = new Set(requested.map((bp) => JSON.stringify([functions ? bp.name : bp.line, bp.condition || ""])));
    const noOp =
        requested.every(
            (bp) =>
                !bp.hitCondition &&
                !bp.logMessage &&
                (functions
                    ? typeof bp.name === "string" && bp.name.length > 0
                    : Number.isInteger(bp.line) && bp.line > 0)
        ) &&
        wanted.size === old.size &&
        [...old.keys()].every((identity) => wanted.has(identity)) &&
        [...old.values()].every((item) => item.dap?.verified && item.enabled !== "n");
    if (noOp)
        return {
            breakpoints: requested.map(
                (bp) => old.get(JSON.stringify([functions ? bp.name : bp.line, bp.condition || ""]))?.dap
            )
        };
    session.internalStop = resume ? { interrupted: false } : null;
    try {
        if (resume) await session.interrupt();
        for (const [identity, item] of old) {
            if (!wanted.has(identity)) {
                await session.mi.command(`-break-delete ${item.number}`);
                old.delete(identity);
            }
        }
        for (const bp of args.breakpoints || []) {
            const identity = JSON.stringify([functions ? bp.name : bp.line, bp.condition || ""]);
            if (updated.has(identity)) {
                results.push(updated.get(identity).dap);
                continue;
            }
            if (old.has(identity)) {
                updated.set(identity, old.get(identity));
                results.push(old.get(identity).dap);
                old.delete(identity);
                continue;
            }
            try {
                if (bp.hitCondition || bp.logMessage)
                    throw debugError("hitConditionUnsupported", "Hit conditions and logpoints are not supported");
                if (!functions && (!Number.isInteger(bp.line) || bp.line < 1))
                    throw debugError("invalidBreakpointLine", "Invalid breakpoint line");
                const location = functions ? bp.name : `${session.remoteSource(source)}:${bp.line}`;
                if (!location) throw debugError("functionRequired", "A function name is required");
                const result = await session.mi.command(
                    `-break-insert ${bp.condition ? `-c ${quote(bp.condition)} ` : ""}${quote(location)}`
                );
                const bkpt = result.bkpt;
                const stored = {
                    number: bkpt.number,
                    dap: { id: session.nextBreakpoint++, verified: false, line: bp.line }
                };
                session.updateBreakpoint(stored, bkpt, false);
                updated.set(identity, stored);
                results.push(stored.dap);
            } catch (error) {
                results.push({ verified: false, message: error.message, line: bp.line });
            }
        }
        for (const item of old.values()) await session.mi.command(`-break-delete ${item.number}`);
        session.breakpoints.set(key, updated);
        return { breakpoints: results };
    } finally {
        const interrupted = session.internalStop?.interrupted;
        session.internalStop = null;
        if (resume && interrupted && !session.ended && !session.disconnecting) {
            try {
                await session.resumeAfterInternalStop();
            } catch {
                // Hidden stop was already reported by resumeAfterInternalStop; preserve setBreakpoints response.
            }
        }
    }
}

function sessionCapability(session, name, fallback) {
    if (typeof session.config?.__emberprobeCapabilities?.[name] === "boolean")
        return session.config.__emberprobeCapabilities[name];
    if (session.config?.__emberprobeNativeDebug && (name === "dataBreakpoints" || name === "rtos")) return false;
    if (typeof session.initialCapabilities?.[name] === "boolean") return session.initialCapabilities[name];
    return fallback;
}

module.exports = {
    interruptWithFallback,
    probeAttachResumeOnStop,
    closeManaged,
    listAdapterBreakpoints,
    withHoverNoCall,
    indexedHover,
    resolveEmptyEvaluation,
    applyBreakpoints,
    sessionCapability
};
