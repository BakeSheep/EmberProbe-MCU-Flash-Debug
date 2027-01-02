"use strict";

const { CACHE_KEYS } = require("../cacheKeys");
const { normalizeWatchList } = require("../validation");
const { parseMemberPath, resolveLayoutPath, createSymbolResolver } = require("../elfSymbols");

class SidebarDataBreakpoints {
    constructor({ host, bridge, vscode }) {
        this.host = host;
        this.bridge = bridge;
        this.vscode = vscode;
        this.tail = Promise.resolve();
    }
    status() {
        const session = this.bridge.activeSession;
        const router = this.host?._backendRouter;
        const externalBackend = router?.findExternalBackendForSession
            ? router.findExternalBackendForSession(session)
            : null;
        const external = externalBackend
            ? externalBackend.facets?.debug?.capabilities?.dataBreakpoints === true
            : session?.configuration?.servertype === "external";
        const capability = this.host?._samplingConfiguration?.status?.()?.capabilities?.dataBreakpoints;
        const backendAllowed = external || !capability || capability.state === "available";
        return {
            sessionId: session?.type === "emberprobe" ? session.id : null,
            paused: this.bridge.paused,
            epoch: this.bridge.stopEpoch,
            available:
                backendAllowed &&
                session?.type === "emberprobe" &&
                !this.bridge.conflict &&
                !this.bridge.replBusy &&
                !this.bridge.transitionKind,
            ...(backendAllowed ? {} : { backendReason: capability.reason || "backend.dataBreakpoints" })
        };
    }
    post(body = {}) {
        const message = { type: "sidebarDataBreakpoints", ...body, ...this.status() };
        this.host._webviewView?.webview.postMessage(message);
        return message;
    }
    changed() {
        // Status invalidates open menus immediately; list is explicitly requested by the view.
        this.post({ invalidated: true });
    }
    adapterMessage(session, message) {
        if (
            session === this.bridge.activeSession &&
            message?.type === "event" &&
            message.event === "emberprobe.sidebarDataBreakpointsChanged"
        )
            this.post(message.body);
    }
    validateName(name) {
        const { symbols } = this.host.readElfSymbols();
        const unsupported = () => new Error(this.host._t("sb.dataUnsupported"));
        let lookupName = name;
        let gdbName = null;
        const parsed = parseMemberPath(name);
        const base = parsed ? parsed.base : name;
        const suffix = parsed ? name.slice(base.length) : "";
        let resolvedSymbol = null;
        try {
            resolvedSymbol = createSymbolResolver(symbols)(base, name);
            if (resolvedSymbol && resolvedSymbol.name !== base) {
                lookupName = resolvedSymbol.name + suffix;
                // Keep readable C++ qualified name for GDB when linkage name is mangled (_Z...).
                if (resolvedSymbol.displayName && resolvedSymbol.displayName !== resolvedSymbol.name) {
                    gdbName = resolvedSymbol.displayName + suffix;
                }
            }
        } catch {
            // Fall through to normalizeWatchList so ambiguous/missing names keep consistent error handling.
        }
        const [entry] = normalizeWatchList([{ name: lookupName }], symbols);
        if (!entry || entry.isComposite || entry.bitSize !== undefined) throw unsupported();
        // GDB can address a declared reference directly. Synthetic .value paths and STL summaries
        // require a real C++ path before they can be used as data breakpoints.
        if (entry.runtimeLayout) {
            const path = parseMemberPath(entry.name);
            const symbol = symbols.find((item) => item.name === (path?.base || entry.name));
            const declaredReference = !path?.segments.length
                ? symbol?.isReference
                : resolveLayoutPath(symbol, symbol?.compositeLayout, path)?.node?.isReference;
            if (!entry.isReference || !declaredReference) throw unsupported();
        }
        if (
            !gdbName &&
            resolvedSymbol &&
            resolvedSymbol.displayName &&
            resolvedSymbol.displayName !== resolvedSymbol.name &&
            /^_Z/.test(resolvedSymbol.name) &&
            entry.name.startsWith(resolvedSymbol.name)
        ) {
            gdbName = resolvedSymbol.displayName + entry.name.slice(resolvedSymbol.name.length);
        }
        return { name: gdbName || entry.name, watchName: entry.name };
    }
    // Bridge requests run one at a time in arrival order. A busy flag rejected the automatic
    // list refresh or the menu's storage query whenever the two overlapped.
    exclusive(task) {
        const run = this.tail.then(task, task);
        this.tail = run.catch(() => {});
        return run;
    }
    current(message) {
        const status = this.status();
        if (!status.available) throw new Error(this.host._t("sb.dataNoSession"));
        if (message.sessionId !== status.sessionId || message.epoch !== status.epoch)
            throw new Error(this.host._t("sb.dataStale"));
        return this.bridge.activeSession;
    }
    async request(message) {
        this.current(message);
        if (!["pause", "list", "info", "add", "enable", "condition", "remove"].includes(message.action))
            throw new Error(this.host._t("sb.dataUnsupported"));
        let condition;
        if (message.action === "condition") {
            // Ask before queueing so an open input box never holds up other menu requests.
            condition = await this.vscode.window.showInputBox({
                prompt: this.host._t("sb.dataConditionPrompt"),
                value: message.condition || "",
                validateInput: (value) =>
                    value.length > 1024 || /[\x00-\x1f\x7f]/.test(value) ? this.host._t("sb.dataUnsupported") : null
            });
            if (condition === undefined) return this.post({ requestId: message.requestId, cancelled: true });
        }
        return this.exclusive(async () => {
            // Re-check after waiting in the queue: a resume or session switch makes the request stale.
            const session = this.current(message);
            if (message.action === "pause") {
                await this.bridge.control("pause");
                if (session !== this.bridge.activeSession) throw new Error(this.host._t("sb.dataStale"));
                return this.post({ requestId: message.requestId, action: "pause" });
            }
            if (message.action !== "list") this.bridge.assertPausedAccess();
            const epoch = this.bridge.stopEpoch;
            const inspection = this.bridge.inspectionEpoch;
            const elfGeneration = this.host._elfService?.generation;
            const args = { action: message.action, generation: message.generation, id: message.id };
            if (["info", "add"].includes(message.action)) Object.assign(args, this.validateName(message.name));
            if (message.action === "add")
                Object.assign(args, {
                    dataId: message.dataId,
                    accessType: message.accessType,
                    description: message.description
                });
            if (message.action === "enable") args.enabled = message.enabled;
            if (message.action === "condition") args.condition = condition;
            const guard = () => {
                if (
                    session !== this.bridge.activeSession ||
                    epoch !== this.bridge.stopEpoch ||
                    inspection !== this.bridge.inspectionEpoch ||
                    elfGeneration !== this.host._elfService?.generation ||
                    this.bridge.transitionKind ||
                    this.bridge.replBusy
                )
                    throw new Error(this.host._t("sb.dataStale"));
            };
            guard();
            const result = await session.customRequest("emberprobe.sidebarDataBreakpoints", args);
            guard();
            return this.post({ ...result, requestId: message.requestId, action: message.action });
        });
    }
    async pruneWatchList(items) {
        const previous = this.host._watchLists.read(CACHE_KEYS.sidebarWatchList);
        const removed = previous
            .filter((entry) => !items.some((item) => item.name === entry.name))
            .map((entry) => entry.name);
        if (!removed.length || this.bridge.activeSession?.type !== "emberprobe") return;
        const session = this.bridge.assertUniqueSession();
        await this.exclusive(async () => {
            const guard = () => {
                if (session !== this.bridge.assertUniqueSession() || this.bridge.replBusy || this.bridge.transitionKind)
                    throw new Error(this.host._t("sb.dataStale"));
            };
            guard();
            const before = await session.customRequest("emberprobe.sidebarDataBreakpoints", { action: "list" });
            guard();
            const covered = before.entries.some((entry) =>
                removed.some(
                    (name) =>
                        entry.name === name || entry.name.startsWith(name + ".") || entry.name.startsWith(name + "[")
                )
            );
            if (!covered) return;
            // Never pause here: a running target is interrupted and resumed by the adapter's
            // whole-set update, so removing a watch row (also from the Agent) cannot halt the MCU.
            await session.customRequest("emberprobe.sidebarDataBreakpoints", { action: "removeNames", names: removed });
        });
    }
}

module.exports = { SidebarDataBreakpoints };
