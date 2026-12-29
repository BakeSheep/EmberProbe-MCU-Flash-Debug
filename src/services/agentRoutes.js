"use strict";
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

function mergeKittyLinkAgentInventory(inventory, kittyService, query) {
    const kittyStatus = kittyService?.status?.();
    if (kittyStatus?.gatewayRunning === true) {
        const gatewaySerial = String(kittyStatus.gateway?.serial || "").trim();
        inventory = {
            ...inventory,
            devices: (inventory?.devices || []).map((device) => {
                const managed =
                    device?.family === "cmsis-dap" &&
                    (gatewaySerial
                        ? [device.serial, device.descriptorSerial, device.trustedSerial].includes(gatewaySerial)
                        : /xrobot|xr-dap|cmsis-dap/i.test(
                              [device.name, device.product, device.title, device.serial].filter(Boolean).join(" ")
                          ));
                return managed
                    ? { ...device, selectable: false, selected: false, reasonKey: "probe.managedByKittyLink" }
                    : device;
            })
        };
    }
    const virtualCards =
        (query.family === "all" || query.family === "cmsis-dap") && !query.vidPid.length
            ? kittyService?.virtualProbeCards?.() || []
            : [];
    if (!virtualCards.length) return inventory;
    const seen = new Set((inventory?.devices || []).map((device) => device.id));
    return {
        ...inventory,
        devices: [
            ...(inventory?.devices || []),
            ...virtualCards
                .filter((card) => !seen.has(card.id))
                .map((card) => ({
                    id: card.id,
                    ...(card.backendId ? { backendId: card.backendId } : {}),
                    family: card.family,
                    name: card.name,
                    title: card.title,
                    detail: card.detail,
                    tooltip: card.tooltip,
                    serial: card.serial,
                    trustedSerial: card.trustedSerial,
                    defaultConfig: card.defaultConfig,
                    selected: card.selected === true,
                    selectable: card.selectable === true,
                    source: "kittylink",
                    icon: card.icon || "wireless",
                    matchesDebugger: card.matchesDebugger === true
                }))
        ]
    };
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
    const debugInspection = () => (inspection ||= new AgentDebugInspection(host._debugBridge));
    let watchpoints;
    const dataBreakpoints = () =>
        (watchpoints ||= new AgentDataBreakpoints({
            host,
            bridge: host._debugBridge,
            group: host._sidebarDataBreakpoints
        }));
    const routes = {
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
            inventory = mergeKittyLinkAgentInventory(inventory, host._kittyLinkService, query);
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
        "probe.select": (params) => host._connectedProbes.selectForAgent(params),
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
        "cubemx.status": (params) => host._cubemxService.status(params || {}),
        "cubemx.check": async (params) => {
            const result = await host._cubemxService.check(params || {});
            if (result.operationId) host._agentOps.showCubeMxProgress(result.operationId);
            return result;
        },
        "cubemx.execute": (params) => host._agentOps.executeCubeMx(params || {}),
        "cubemx.permission": (params) => host._cubemxService.permission(params || {}),
        "cubemx.cancel": (params) => host._cubemxService.cancel(params || {}),
        "deployment.plan": (params) => host._deploymentController.offlinePlan(params),
        "flash.authorize": (params) => host._agentFlashService.authorize(params || {}),
        "flash.execute": (params) => host._agentFlashService.execute(params || {}),
        "flash.verify": (params) => host._agentFlashService.execute(params || {}, true),
        "flash.permission": (params) => host._agentFlashService.permission(params || {}),
        "watch.add": (params) => host._agentOps.addWatch(params),
        "watch.list": (params) => host._agentOps.listWatch(params),
        "watch.remove": (params) => host._agentOps.removeWatch(params || {}),
        "chart.panels.list": () => host._agentOps.listLivePanels(),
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
        "rtt.read": (params) => rtt.read(params),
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
        "svd.download": (_params, context) => host._svdManager.downloadForAgent(context),
        "peripherals.list": (params) => host._svdPeripheralService.list(params || {}),
        "peripherals.read": (params) => host._svdPeripheralService.read(params || {}),
        "peripherals.write": (params) => host._svdPeripheralService.write(params || {}),
        "debug.status": () => {
            const status = host._debugControlService.status();
            if (!status.paused || !status.session?.id) return status;
            const evidence = host._firmwareRecord?.runtimeStatus?.(status.session.id);
            return evidence ? { ...status, firmwareConsistency: evidence } : status;
        },
        "debug.inspect": (params) => debugInspection().inspect(params || {}),
        "debug.evaluate": (params) => debugInspection().evaluate(params || {}),
        "memory.read": (params) => debugInspection().readMemory(params || {}),
        "rtos.status": () => host._rtosViewService.status(),
        "rtos.snapshot": (params) => {
            if (params?.includeStackUsage !== undefined && typeof params.includeStackUsage !== "boolean")
                throw Object.assign(new Error("includeStackUsage must be boolean"), {
                    code: "DEBUG_INSPECTION_INVALID"
                });
            return host._rtosViewService.refresh(params?.includeStackUsage !== false);
        },
        "debug.select": (params) => host._selectDebugSession(params || {}),
        "debug.start": (params) => {
            if (params?.attach !== undefined && typeof params.attach !== "boolean")
                throw Object.assign(new Error("attach must be boolean"), { code: "INVALID_PARAMS" });
            const feature = params?.attach === true ? "attachDebug" : "debug";
            host._samplingConfiguration?.assertAvailable(feature);
            if (requiresFlashConfirmationForDebugLaunch() && params?.attach !== true)
                throw Object.assign(new Error("Use the Flash confirmation flow before attaching with this backend"), {
                    code: "FLASH_CONFIRMATION_REQUIRED",
                    retryable: false
                });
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
        },
        "uart.status": () => host._kittyLinkService.uartStatusSnapshot(),
        "kittylink.slots": () => {
            const status = host._kittyLinkService?.status?.();
            if (!status) return { available: false, slots: [], activeSlots: [] };
            return {
                available: true,
                gatewayRunning: status.gatewayRunning === true,
                connected: status.connected === true,
                queued: status.queued === true,
                localMode: status.localMode === true,
                address: status.address || "",
                slot: status.slot,
                activeSlots: status.activeSlots || [],
                connectingAll: status.connectingAll === true,
                bridgeError: status.bridgeError || "",
                slots: (status.slots || []).map((slot) => ({
                    slot: slot.slot,
                    valid: slot.valid === true,
                    online: slot.online === true,
                    scanVerified: slot.scanVerified !== false,
                    alias: slot.alias || "",
                    rssi: slot.rssi ?? null,
                    busy: slot.busy === true,
                    waitingClients: Number(slot.waitingClients || 0),
                    ownedBySelf:
                        status.slot === slot.slot ||
                        (status.activeSlots || []).some((entry) => entry.slot === slot.slot)
                }))
            };
        },
        "kittylink.connectAll": async () => {
            const activeSlots = await host._kittyLinkService.connectAllOnlineInteractive();
            return { ok: true, activeSlots };
        },
        "uart.configure": (params) => host._kittyLinkService.setUartConfig(params || {}),
        "uart.read": (params) => host._kittyLinkService.uartRead(params || {}),
        "uart.write": (params) => host._kittyLinkService.uartWrite(params || {}),
        "uart.close": () => host._kittyLinkService.uartClose()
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
module.exports = { createAgentRoutes };
