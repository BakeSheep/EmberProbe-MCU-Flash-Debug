"use strict";
const path = require("node:path");
const { listProbes } = require("../hardware/probeInventory");
const { matchesUsbIds, normalizeInventoryQuery } = require("../hardware/probeProfile");
const { AgentDebugInspection } = require("./agentDebugInspection");
const { RttAgentService } = require("./rttAgentService");
const { AgentDataBreakpoints } = require("./agentDataBreakpoints");
const { createDefaultBackendRegistry } = require("../backends");

const FEATURES = {
    "flash.authorize": "flash",
    "flash.execute": "flash",
    "flash.verify": "flash",
    "rtt.start": "rtt",
    "rtt.write": "rtt",
    "variables.write": "variables",
    "variables.read": "variables",
    "variables.sample": "sampling",
    "chip.read": "chip",
    "target.control": "targetControl",
    "fault.read": "fault",
    "peripherals.read": "peripherals",
    "peripherals.write": "peripherals",
    "probe.scan.targets": "targetScan",
    "rtos.snapshot": "rtos"
};

const WORKSPACE_STATUS_SECTIONS = new Set([
    "overview",
    "config",
    "capabilities",
    "permissions",
    "build",
    "sampling",
    "rtt",
    "debug",
    "charts",
    "watch",
    "discover",
    "backend",
    "cubemx"
]);

const WORKSPACE_CONFIG_KEYS = new Set([
    "elf",
    "mcu",
    "debugger",
    "svd",
    "svdHash",
    "iocPath",
    "memorySource",
    "adapterSpeedKhz",
    "transport",
    "probeSerial",
    "debugSession",
    "resetPermissions",
    "settings"
]);

const DIRECT_CONFIG_KEYS = ["elf", "mcu", "debugger", "svd", "iocPath", "adapterSpeedKhz", "transport"];
const PERMISSION_ROUTE = {
    flash: "flash.permission",
    variables: "variables.write.permission",
    cubemx: "cubemx.permission",
    rtt: "rtt.input.permission"
};

function safeNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stateVersion(host) {
    const cache = host._elfService?.cache;
    const sha = cache?.elf?.sha256 || cache?.result?.elf?.sha256 || cache?.sha256;
    return {
        configRev: safeNumber(host._configurationStore?.revision),
        elfSha256: typeof sha === "string" && sha ? sha : null,
        backendGeneration: safeNumber(host._backendRouter?.generation),
        debugStopEpoch: safeNumber(host._debugBridge?.stopEpoch)
    };
}

function attachStateVersion(host, value) {
    const attach = (resolved) =>
        resolved && typeof resolved === "object" && !Array.isArray(resolved)
            ? { ...resolved, stateVersion: stateVersion(host) }
            : resolved;
    return typeof value?.then === "function" ? value.then(attach) : attach(value);
}

function targetIdentity(host, config) {
    const active = host._backendRouter?.activeBackend?.();
    const backend = active?.id ?? config.backendStatus?.backend ?? config.backend;
    const requestedBackend = config.backendStatus?.requestedBackend ?? config.backend;
    return {
        backend,
        requestedBackend,
        pending: backend !== requestedBackend,
        ...(active?.agentTarget?.(config) ?? { target: config.mcu })
    };
}

async function readContext(host, routes, rtt) {
    const config = await host._configurationSnapshot();
    const debug = routes["debug.status"]();
    const sampling = await routes["sampling.status"]({});
    const rttState = rtt.status();
    const rtos = routes["rtos.status"]();
    return {
        ...targetIdentity(host, config),
        elf: config.elf,
        probe: config.selectedProbe || null,
        capabilities: config.backendStatus?.capabilities,
        health: config.backendStatus?.health,
        availableBackends: config.backendStatus?.availableBackends,
        debug,
        sampling,
        rtt: { state: rttState.state, channels: rttState.channels },
        rtos,
        operations: host._probeCoordinator.snapshot(),
        fullAccess: host._agentPermissions.isAllowed(),
        stateVersion: stateVersion(host)
    };
}

async function readWorkspaceStatus(host, routes, rtt, params = {}) {
    const requested = params?.sections === undefined ? ["overview"] : params.sections;
    if (
        !Array.isArray(requested) ||
        !requested.length ||
        requested.some((name) => typeof name !== "string" || !WORKSPACE_STATUS_SECTIONS.has(name))
    ) {
        throw Object.assign(new Error("Invalid workspace_status sections"), { code: "INVALID_PARAMS" });
    }
    const sections = [...new Set(requested)];
    if (sections.length !== requested.length) {
        throw Object.assign(new Error("Duplicate workspace_status sections"), { code: "INVALID_PARAMS" });
    }

    let snapshotPromise = null;
    const getSnapshot = () => (snapshotPromise ||= Promise.resolve(host._configurationSnapshot()));
    const readPerm = async (routeName) => {
        try {
            return await routes[routeName]({ action: "status" });
        } catch (error) {
            return { error: { code: error?.code || "ERROR", message: String(error?.message || error) } };
        }
    };

    const readSection = async (name) => {
        switch (name) {
            case "overview": {
                const config = await getSnapshot();
                const debug = await Promise.resolve(routes["debug.status"]());
                const sampling = await Promise.resolve(routes["sampling.status"]({}));
                const rttState = await Promise.resolve(rtt.status());
                const folder =
                    host._commandContext?.()?.folder?.uri?.fsPath ||
                    host._agentOps?._vscode?.workspace?.workspaceFolders?.[0]?.uri?.fsPath ||
                    "";
                const ops = host._probeCoordinator?.snapshot?.() || {};
                const activeOperations = Object.entries(ops)
                    .filter(([, active]) => active === true)
                    .map(([op]) => op);
                const probe = config.selectedProbe
                    ? {
                          deviceId: config.selectedProbe.deviceId || "",
                          family: config.selectedProbe.family || "",
                          probe: config.selectedProbe.probe || "",
                          probeSerial: config.selectedProbe.probeSerial || ""
                      }
                    : null;
                return {
                    workspace: typeof folder === "string" && folder ? path.basename(folder) : "",
                    ...targetIdentity(host, config),
                    elf: typeof config.elf === "string" ? config.elf : "",
                    debugger: typeof config.debugger === "string" ? config.debugger : "",
                    mcu: typeof config.mcu === "string" ? config.mcu : "",
                    iocPath: typeof config.iocPath === "string" ? config.iocPath : "",
                    svd: typeof config.svd === "string" ? config.svd : "",
                    probe,
                    fullAccess: Boolean(host._agentPermissions?.isAllowed?.()),
                    debugState: debug?.state || (debug?.paused ? "paused" : "inactive"),
                    samplingRunning: Boolean(sampling?.running),
                    rttState: rttState?.state || "idle",
                    activeOperations
                };
            }
            case "config": {
                const config = await routes["config.get"](
                    params?.resolveOpenOcd === true ? { resolveOpenOcd: true } : {}
                );
                let memorySource = null;
                try {
                    memorySource = await routes["memory.source.get"]();
                } catch {
                    memorySource = null;
                }
                return { ...config, memorySource };
            }
            case "capabilities": {
                const config = await getSnapshot();
                return (
                    config.backendStatus || {
                        backend: config.backend,
                        capabilities: null,
                        availableBackends: [],
                        health: null
                    }
                );
            }
            case "permissions":
                return {
                    fullAccess: Boolean(host._agentPermissions?.isAllowed?.()),
                    flash: await readPerm("flash.permission"),
                    variables: await readPerm("variables.write.permission"),
                    cubemx: await readPerm("cubemx.permission"),
                    rtt: await readPerm("rtt.input.permission")
                };
            case "build":
                return routes["build.status"]();
            case "sampling":
                return routes["sampling.status"]({});
            case "rtt":
                return rtt.status();
            case "debug": {
                const debug = await Promise.resolve(routes["debug.status"]());
                const rtos = await Promise.resolve(routes["rtos.status"]());
                return { ...debug, rtos };
            }
            case "charts": {
                const panels = await Promise.resolve(routes["chart.panels.list"]());
                let history = null;
                try {
                    history = await Promise.resolve(
                        routes["chart.history.status"](params?.panelId !== undefined ? { panelId: params.panelId } : {})
                    );
                } catch (error) {
                    if (error?.code !== "LIVE_PANEL_NOT_OPEN") throw error;
                }
                return { panels, history };
            }
            case "watch":
                return routes["watch.list"](params?.panelId !== undefined ? { panelId: params.panelId } : {});
            case "discover":
                return routes["project.discover"]();
            case "backend":
                return routes["openocd.check"]();
            case "cubemx":
                return routes["cubemx.detect"]();
            default:
                throw Object.assign(new Error(`Unknown section: ${name}`), { code: "INVALID_PARAMS" });
        }
    };

    const output = {};
    const errors = {};
    const failedIndices = [];
    let firstError = null;
    for (let index = 0; index < sections.length; index++) {
        const name = sections[index];
        try {
            output[name] = await readSection(name);
        } catch (error) {
            firstError ||= error;
            failedIndices.push(index);
            errors[name] = {
                index,
                section: name,
                code: error?.code || "ERROR",
                message: String(error?.message || error)
            };
        }
    }
    if (failedIndices.length === sections.length) throw firstError;
    if (failedIndices.length > 0) {
        return {
            status: "partial",
            succeeded: sections.length - failedIndices.length,
            failed: failedIndices.length,
            failedIndices,
            ...output,
            errors,
            stateVersion: stateVersion(host)
        };
    }
    return { ...output, stateVersion: stateVersion(host) };
}

async function updateWorkspaceConfig(host, routes, params, context) {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
        throw Object.assign(new Error("Configuration update must be an object"), { code: "INVALID_PARAMS" });
    }
    const keys = Object.keys(params);
    if (!keys.length) {
        throw Object.assign(new Error("Provide at least one configuration field to update"), {
            code: "INVALID_PARAMS"
        });
    }
    for (const key of keys) {
        if (!WORKSPACE_CONFIG_KEYS.has(key)) {
            throw Object.assign(new Error(`Unsupported workspace_config key: ${key}`), { code: "INVALID_PARAMS" });
        }
    }
    if (params.svd !== undefined && params.svdHash !== undefined) {
        throw Object.assign(new Error("Pass either svd or svdHash, not both"), { code: "INVALID_PARAMS" });
    }

    const configValues = {};
    for (const key of DIRECT_CONFIG_KEYS) {
        if (params[key] !== undefined) configValues[key] = params[key];
    }
    if (params.settings !== undefined) {
        if (!params.settings || typeof params.settings !== "object" || Array.isArray(params.settings)) {
            throw Object.assign(new Error("settings must be a plain object"), { code: "INVALID_PARAMS" });
        }
        const entries = Object.entries(params.settings);
        if (!entries.length) {
            throw Object.assign(new Error("settings must contain at least one key"), { code: "INVALID_PARAMS" });
        }
        for (const [rawKey, value] of entries) {
            const key = rawKey.startsWith("emberprobe.") ? rawKey.slice("emberprobe.".length) : rawKey;
            if (!key) {
                throw Object.assign(new Error(`Unsupported configuration key: ${rawKey}`), {
                    code: "UNSUPPORTED_CONFIG"
                });
            }
            if (Object.hasOwn(configValues, key)) {
                throw Object.assign(new Error(`Duplicate configuration key: ${key}`), { code: "INVALID_PARAMS" });
            }
            configValues[key] = value;
        }
    }
    if (Object.hasOwn(configValues, "svd") && params.svdHash !== undefined) {
        throw Object.assign(new Error("Pass either svd or svdHash, not both"), { code: "INVALID_PARAMS" });
    }

    let resetScopes = null;
    if (params.resetPermissions !== undefined) {
        if (
            !Array.isArray(params.resetPermissions) ||
            !params.resetPermissions.length ||
            params.resetPermissions.some((scope) => !["flash", "variables", "cubemx", "rtt", "all"].includes(scope))
        ) {
            throw Object.assign(new Error("Invalid resetPermissions scope"), { code: "INVALID_PARAMS" });
        }
        resetScopes = params.resetPermissions.includes("all")
            ? ["flash", "variables", "cubemx", "rtt"]
            : [...new Set(params.resetPermissions)];
    }

    let probeId;
    if (params.probeSerial !== undefined) {
        if (typeof params.probeSerial !== "string") {
            throw Object.assign(new Error("probeSerial must be a string"), { code: "INVALID_PARAMS" });
        }
        const trimmed = params.probeSerial.trim();
        if (!trimmed) {
            probeId = "";
        } else {
            const inventory = await routes["probe.list"]({});
            const matches = (inventory?.devices || []).filter((device) => {
                const candidates = [device?.trustedSerial, device?.serial].filter(Boolean);
                return candidates.some((serial) => String(serial).trim().toLowerCase() === trimmed.toLowerCase());
            });
            if (!matches.length) {
                throw Object.assign(new Error(`No connected probe matches serial ${trimmed}`), {
                    code: "PROBE_SELECTED_NOT_FOUND"
                });
            }
            if (matches.length > 1) {
                throw Object.assign(new Error(`Multiple probes match serial ${trimmed}; use probe_select(deviceId)`), {
                    code: "PROBE_SELECTION_REQUIRED"
                });
            }
            probeId = matches[0].id;
        }
    }
    const updated = [];
    const details = {};
    const step = async (fn) => {
        try {
            return await fn();
        } catch (error) {
            if (updated.length && error && typeof error === "object") {
                error.details = { ...(error.details || {}), partiallyUpdated: [...updated] };
            }
            throw error;
        }
    };

    if (Object.keys(configValues).length) {
        details.config = await step(() => routes["config.set"]({ values: configValues }, context));
        updated.push(...Object.keys(configValues));
    }
    if (params.svdHash !== undefined) {
        details.svd = await step(() => routes["svd.bind"]({ hash: params.svdHash }));
        updated.push("svdHash");
    }
    if (params.memorySource !== undefined) {
        details.memorySource = await step(() => routes["memory.source.set"]({ file: params.memorySource }));
        updated.push("memorySource");
    }
    if (probeId !== undefined) {
        await step(async () => {
            if (probeId === "") {
                await host._connectedProbes.select("");
                details.probe = { deviceId: "", state: "cleared" };
            } else details.probe = await routes["probe.select"]({ deviceId: probeId });
        });
        updated.push("probeSerial");
    }
    if (params.debugSession !== undefined) {
        details.debugSession = await step(() => routes["debug.select"](params.debugSession));
        updated.push("debugSession");
    }
    if (resetScopes) {
        const resetResults = {};
        for (const scope of resetScopes) {
            resetResults[scope] = await step(() => routes[PERMISSION_ROUTE[scope]]({ action: "reset" }));
        }
        details.resetPermissions = resetResults;
        updated.push("resetPermissions");
    }

    return { updated, ...details, stateVersion: stateVersion(host) };
}

function summarizeOperationResult(op) {
    const r = op.result;
    if (!r || typeof r !== "object") return undefined;
    if (op.type === "deepCheck") {
        return {
            status: r.status,
            ...(r.message ? { message: r.message } : {}),
            driftCount: Array.isArray(r.drift) ? r.drift.length : 0,
            ...(Array.isArray(r.drift) && r.drift.length ? { drift: r.drift.slice(0, 20) } : {}),
            ...(Array.isArray(r.newFiles) && r.newFiles.length ? { newFiles: r.newFiles.slice(0, 20) } : {}),
            ...(Array.isArray(r.userCodeChanges) && r.userCodeChanges.length
                ? { userCodeChanges: r.userCodeChanges.slice(0, 20) }
                : {}),
            ...(Array.isArray(r.unclassifiedChanges) && r.unclassifiedChanges.length
                ? { unclassifiedChanges: r.unclassifiedChanges.slice(0, 20) }
                : {}),
            staleCandidatesCount: Array.isArray(r.staleCandidates) ? r.staleCandidates.length : 0
        };
    }
    return {
        generated: !!r.generated,
        changesCount: Array.isArray(r.changes) ? r.changes.length : 0,
        warningCount: r.warningCount || 0,
        ...(r.backup ? { backup: r.backup } : {}),
        ...(r.diagnosticsPath ? { diagnosticsPath: r.diagnosticsPath } : {})
    };
}

async function operationStatus(host, params) {
    const op = await host._cubemxService.status(params || {});
    if (params?.summary !== true) return op;
    const { status, operationId, type, stage, diagnostic, error, message, diagnosticsPath, logPath } = op;
    const details = error?.details && typeof error.details === "object" ? error.details : undefined;
    const result = status === "succeeded" ? summarizeOperationResult(op) : undefined;
    return {
        status,
        operationId,
        ...(type ? { type } : {}),
        stage,
        diagnostic,
        message,
        ...(diagnosticsPath ? { diagnosticsPath } : {}),
        ...(logPath ? { logPath } : {}),
        ...(result ? { result } : {}),
        ...(error
            ? {
                  error: {
                      code: error.code,
                      message: error.message,
                      failureLine: details?.failureLine,
                      ...(details?.logPath ? { logPath: details.logPath } : {}),
                      ...(details?.diagnosticsPath ? { diagnosticsPath: details.diagnosticsPath } : {}),
                      ...(details?.notReadyIps?.length ? { notReadyIps: details.notReadyIps } : {}),
                      ...(details?.warningSummary ? { warningSummary: details.warningSummary } : {})
                  }
              }
            : {})
    };
}

function taskSnapshot(host, params) {
    if (params?.includeStackUsage !== undefined && typeof params.includeStackUsage !== "boolean")
        throw Object.assign(new Error("includeStackUsage must be boolean"), {
            code: "DEBUG_INSPECTION_INVALID"
        });
    const task = params?.task ?? "";
    if (typeof task !== "string" || task.length > 128)
        throw Object.assign(new Error("Invalid task filter"), { code: "DEBUG_INSPECTION_INVALID" });
    const snapshot = host._rtosViewService.refresh(params?.includeStackUsage !== false, task || undefined);
    if (!task) return snapshot;
    return Promise.resolve(snapshot).then((value) => ({
        ...value,
        total: value.tasks?.length || 0,
        tasks: (value.tasks || []).filter((t) =>
            String(t.name || "")
                .toLowerCase()
                .includes(task.toLowerCase())
        )
    }));
}

function createAgentRoutes(host, probes = listProbes) {
    const listProbes = probes;
    const externalDebug = () => host._debugBridge?.activeSession?.configuration?.servertype === "external";
    let fallbackRegistry = null;
    const resolveDescriptor = (backendId) => {
        if (typeof backendId !== "string" || !backendId) return null;
        if (typeof host._backendRouter?.getBackend === "function") return host._backendRouter.getBackend(backendId);
        if (typeof host._backendRegistry?.get === "function") return host._backendRegistry.get(backendId);
        fallbackRegistry ||= createDefaultBackendRegistry(host, { vscode: null });
        return fallbackRegistry.get(backendId) || null;
    };
    const usesOpenOcdEnvironment = (statusOrSnapshot) => {
        if (typeof statusOrSnapshot?.usesOpenOcdEnvironment === "boolean")
            return statusOrSnapshot.usesOpenOcdEnvironment;
        const id = statusOrSnapshot?.backend;
        if (typeof id !== "string" || !id) return true;
        const descriptor = resolveDescriptor(id);
        return descriptor ? descriptor.usesOpenOcdEnvironment === true : false;
    };
    const requiresFlashConfirmationForDebugLaunch = () => {
        const status = host._samplingConfiguration?.status?.();
        if (typeof status?.debugRequiresFlashConfirmation === "boolean") return status.debugRequiresFlashConfirmation;
        const active =
            typeof host._backendRouter?.activeBackend === "function"
                ? host._backendRouter.activeBackend()
                : resolveDescriptor(status?.backend);
        return active?.facets?.debug?.capabilities?.requiresFlashConfirmationBeforeLaunch === true;
    };
    let inspection;
    const rtt = new RttAgentService(host);
    // One instance keeps the handle table shared by inspect, evaluate and memory reads.
    const debugInspection = () =>
        (inspection ||= new AgentDebugInspection(host._debugBridge, {
            elfMemoryProvider: () => {
                try {
                    const memory = host.readElfSymbols?.()?.memory;
                    const sections = [...(memory?.flash?.sections || []), ...(memory?.ram?.sections || [])];
                    return sections
                        .map((s) => ({
                            start: Number(s.address) >>> 0,
                            end: (Number(s.address) >>> 0) + (Number(s.size) || 0)
                        }))
                        .filter((r) => r.end > r.start);
                } catch {
                    return [];
                }
            }
        }));
    let watchpoints;
    const dataBreakpoints = () =>
        (watchpoints ||= new AgentDataBreakpoints({
            host,
            bridge: host._debugBridge,
            group: host._sidebarDataBreakpoints
        }));
    const routes = {
        "workspace.status": (params) => readWorkspaceStatus(host, routes, rtt, params || {}),
        "workspace.config": (params, context) => updateWorkspaceConfig(host, routes, params, context),
        "context.get": () => readContext(host, routes, rtt),
        "config.get": async (params) => {
            const snapshot = await host._configurationSnapshot();
            if (params?.resolveOpenOcd === true) {
                const isNonOpenOcd = !usesOpenOcdEnvironment(snapshot);
                try {
                    host._samplingConfiguration?.assertAvailable("flash");
                } catch (error) {
                    if (
                        isNonOpenOcd ||
                        ["PROBE_CONFIGURATION_BUSY", "BACKEND_BLOCKED", "BACKEND_UNSUPPORTED"].includes(error?.code)
                    ) {
                        return { ...snapshot, flashUnavailable: { code: error.code, message: error.message } };
                    }
                    throw error;
                }
                if (isNonOpenOcd) return snapshot;
                return {
                    ...snapshot,
                    resolvedOpenOcdPath: await host._agentFlashService.resolveOpenOcd(snapshot.openocdPath)
                };
            }
            return snapshot;
        },
        "probe.list": async (params = {}) => {
            const query = normalizeInventoryQuery(params);
            const activeBackend = host._backendRouter?.activeBackend?.();
            const usePassiveInventory =
                activeBackend?.facets?.discovery?.usesPassiveInventoryForAgent === true ||
                (!activeBackend && typeof host._connectedProbes?.scan === "function");
            let inventory;
            let selectedId = "";
            if (usePassiveInventory) {
                const native = await host._connectedProbes.scan();
                inventory = {
                    ...native,
                    devices: (native.devices || []).filter(
                        (device) =>
                            matchesUsbIds(device, query.vidPid) &&
                            (query.family === "all" || device.family === query.family)
                    )
                };
                selectedId = await Promise.resolve()
                    .then(() => host._connectedProbes.selectedDeviceId?.(native))
                    .catch(() => "");
            } else {
                [inventory, selectedId] = await Promise.all([
                    listProbes(query.vidPid.length ? query : { family: query.family }),
                    // Resolved against every connected probe, so a filtered list cannot make a device look unique.
                    // The marker is informational; failing to resolve it never fails the listing.
                    Promise.resolve()
                        .then(() => host._connectedProbes.selectedDeviceId?.())
                        .catch(() => "")
                ]);
            }
            // Discovery cards are sidebar-only. Never expose host action data through the Agent inventory.
            if (inventory?.cards || inventory?.devices?.some?.((device) => device?.cardActions)) {
                const { cards: _cards, ...physical } = inventory;
                inventory = {
                    ...physical,
                    devices: (physical.devices || []).map((device) => {
                        if (!device?.cardActions) return device;
                        const { cardActions: _actions, payload: _payload, command: _command, ...details } = device;
                        return details;
                    })
                };
            }
            const endpoints =
                typeof host._backendRouter?.discoverEndpoints === "function"
                    ? await Promise.resolve()
                          .then(() => host._backendRouter.discoverEndpoints())
                          .catch(() => [])
                    : [];
            const hasEndpoints = Array.isArray(endpoints) && endpoints.length > 0;
            const markSelected = typeof selectedId === "string" && selectedId && Array.isArray(inventory?.devices);
            if (!markSelected && !hasEndpoints) return inventory;
            return {
                ...inventory,
                ...(markSelected
                    ? {
                          devices: inventory.devices.map((device) =>
                              String(device?.id || "").toUpperCase() === selectedId.toUpperCase()
                                  ? { ...device, selected: true }
                                  : device
                          )
                      }
                    : {}),
                ...(hasEndpoints ? { endpoints } : {})
            };
        },
        "probe.select": (params) => attachStateVersion(host, host._connectedProbes.selectForAgent(params)),
        "probe.scan.targets": (params, context) => host._connectedProbes.scanTargets(params || {}, { context }),
        "project.discover": () => host._agentOps.discoverProject(),
        "openocd.check": () => {
            const status = host._samplingConfiguration?.status?.();
            if (status && !usesOpenOcdEnvironment(status)) {
                return {
                    state: "not_active",
                    backend: status.backend,
                    health: host._backendRouter?.healthStatus?.(status.backend) || null
                };
            }
            return host._openOcdStatusService.checkEnvironment(false);
        },
        "config.set": (params, context) => host._agentOps.setConfiguration(params.values || {}, context),
        "cubemx.detect": async () => {
            // Both generators are reported; the selected project file decides which one runs.
            const cubemx2 = await host._cubemxConfiguration.detect("cubemx2");
            const tool = await host._cubemxConfiguration.detect();
            if (!tool && !cubemx2) return null;
            return tool ? { ...tool, cubemx2: cubemx2 || null } : { cubemx: null, cubemx2 };
        },
        "cubemx.inspect": (params) => host._cubemxService.inspect(params || {}),
        "cubemx.query": (params) => host._cubemxService.query(params || {}),
        "cubemx.prepare": (params) => host._cubemxService.prepare(params || {}),
        "cubemx.candidate": (params) => host._cubemxService.generateCandidate(params || {}),
        "cubemx.start": (params) => host._agentOps.startCubeMxOperation(params || {}),
        "cubemx.status": (params) => operationStatus(host, params),
        "cubemx.check": async (params, context) => {
            const result = await host._cubemxService.check(params || {}, context);
            if (!params?.wait && result.operationId) host._agentOps.showCubeMxProgress(result.operationId);
            return result;
        },
        "cubemx.execute": (params, context) => host._agentOps.executeCubeMx(params || {}, context),
        "cubemx.init": (params, context) => host._cubemxService.init(params || {}, context),
        "cubemx.permission": (params) => host._cubemxService.permission(params || {}),
        "cubemx.cancel": (params) => {
            if (typeof params?.operationId !== "string" || !params.operationId.trim())
                throw Object.assign(new Error("Specify the CubeMX operation to cancel"), { code: "INVALID_PARAMS" });
            return host._cubemxService.cancel(params);
        },
        "deployment.list": () => host._deploymentController.offlineProfiles(),
        "variables.describe": (params) => host._agentOps.describeVariable(params || {}),
        "chart.fft": (params) => host._agentOps.chartFft(params || {}),
        "build.status": () => host._agentOps.buildStatus(),
        "project.build": (params, context) =>
            attachStateVersion(host, host._agentOps.buildProject(params || {}, context)),
        "deployment.plan": (params) => host._deploymentController.offlinePlan(params),
        "flash.authorize": (params) => host._agentFlashService.authorize(params || {}),
        "flash.execute": (params) => attachStateVersion(host, host._agentFlashService.execute(params || {})),
        "flash.verify": (params) => attachStateVersion(host, host._agentFlashService.execute(params || {}, true)),
        "flash.permission": (params) => host._agentFlashService.permission(params || {}),
        "watch.add": (params) => host._agentOps.addWatch(params),
        "watch.list": (params) => host._agentOps.listWatch(params),
        "watch.remove": (params) => host._agentOps.removeWatch(params || {}),
        "chart.panels.list": () => host._agentOps.listLivePanels(),
        "chart.history.query": (params, context) => host._agentOps.queryHistory(params || {}, context),
        "chart.history.status": (params) => host._agentOps.historyStatus(params || {}),
        "chart.history.clear": (params) => host._agentOps.clearHistory(params || {}),
        "variables.list": (params) => host._agentOps.listVariables(params || {}),
        "variables.exportCsv": (params) => host._agentOps.exportCsv(params || {}),
        "variables.read": (params) => host._agentOps.readVariables(params),
        "variables.sample": (params, context) => host._agentOps.sampleVariables(params, true, context),
        "sampling.status": (params) => host._agentOps.controlSampling("status", params),
        "sampling.configure": (params) => host._sampling.configure(params),
        "sampling.start": (params) => host._agentOps.controlSampling("start", params),
        "sampling.stop": (params) => host._agentOps.controlSampling("stop", params),
        "rtt.status": (params) => rtt.status(params),
        "rtt.configure": (params) => rtt.configure(params),
        "rtt.record": (params) => rtt.record(params),
        "rtt.read": (params, context) => rtt.read(params, context),
        "rtt.start": (params) => rtt.start(params),
        "rtt.stop": (params) => rtt.stop(params),
        "rtt.write": (params) => rtt.write(params),
        "rtt.input.permission": (params) => rtt.permission(params),
        "variables.write": (params) => host._writes.writeAgentVariables(params),
        "variables.write.permission": (params) => host._writes.agentPermission(params),
        "chip.read": () => host.readChipInfoAction(true),
        "target.control": (params) => host._chipInfoService.control(params?.action, true),
        "fault.read": () => host._agentOps.readFault(),
        "elf.analyze": (params) => host._analyzeElf(params || {}),
        "memory.source.get": () => host._getMemoryAnalysisController().getSource(),
        "memory.source.set": (params) => host._getMemoryAnalysisController().setSource(params),
        "svd.list": (params) => host._svdManager.listLibrary(params || {}),
        "svd.bind": (params) => host._svdManager.bindLibrary(params),
        "svd.download": (params, context) => host._svdManager.downloadForAgent(params || {}, context),
        "peripherals.list": (params) => host._svdPeripheralService.list(params || {}),
        "peripherals.read": (params) => host._svdPeripheralService.read(params || {}),
        "peripherals.write": (params) => host._svdPeripheralService.write(params || {}),
        "debug.status": () => {
            const status = host._debugControlService.status();
            if (!status.paused || !status.session?.id) return status;
            const evidence = host._firmwareRecord?.runtimeStatus?.(status.session.id);
            const bridge = host._debugBridge;
            return {
                ...status,
                inspectionEpoch: bridge?.inspectionEpoch || 0,
                inspectionBusy: Boolean(bridge?.writing || bridge?.replBusy || bridge?.transitionKind),
                ...(evidence ? { firmwareConsistency: evidence } : {})
            };
        },
        "debug.snapshot": (params) => debugInspection().snapshot(params || {}),
        "debug.inspect": (params) => debugInspection().inspect(params || {}),
        "debug.evaluate": (params) => debugInspection().evaluate(params || {}),
        "memory.read": (params) => debugInspection().readMemory(params || {}),
        "rtos.status": () => host._rtosViewService.status(),
        "rtos.snapshot": (params) => taskSnapshot(host, params),
        "debug.select": (params) => host._selectDebugSession(params || {}),
        "debug.start": (params) => {
            if (params?.attach !== undefined && typeof params.attach !== "boolean")
                throw Object.assign(new Error("attach must be boolean"), { code: "INVALID_PARAMS" });
            const feature = params?.attach === true ? "attachDebug" : "debug";
            host._samplingConfiguration?.assertAvailable(feature);
            if (requiresFlashConfirmationForDebugLaunch() && params?.attach !== true)
                throw Object.assign(
                    new Error("Use flash_program confirmation before starting debug with flash on this backend"),
                    {
                        code: "FLASH_CONFIRMATION_REQUIRED",
                        retryable: false
                    }
                );
            return host._debugControlService.start(params || {});
        },
        "debug.control": (params) => host._debugControlService.control(params || {}),
        "debug.breakpoints.list": async () => ({
            ...(await host._debugControlService.listBreakpoints()),
            dataBreakpoints: await dataBreakpoints().list()
        }),
        // Data breakpoints are the sidebar's watchpoint group in the built-in debugger, not VS Code breakpoints.
        "debug.breakpoints.update": (params) => {
            if (params?.type !== "data") return host._debugControlService.updateBreakpoints(params || {});
            if (!externalDebug()) host._samplingConfiguration?.assertAvailable("dataBreakpoints");
            return dataBreakpoints().update(params);
        }
    };
    for (const [method, feature] of Object.entries(FEATURES)) {
        const handle = routes[method];
        routes[method] = (...args) => {
            const usesExternalDap =
                (feature === "variables" ||
                    feature === "sampling" ||
                    feature === "peripherals" ||
                    feature === "rtos") &&
                externalDebug() &&
                host._debugBridge.paused;
            if (!usesExternalDap) host._samplingConfiguration?.assertAvailable(feature);
            return handle(...args);
        };
    }
    return routes;
}
module.exports = { createAgentRoutes, stateVersion, WORKSPACE_STATUS_SECTIONS };
