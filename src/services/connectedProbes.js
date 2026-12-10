"use strict";
const validation = require("../validation");
const { resolveJlinkDriverTarget } = require("./jlinkDriverChoice");
const { ProbeSelectionStore } = require("./probeSelectionStore");
const { ProbeInventoryService } = require("./probeInventoryService");
const { listProbes: defaultListProbes } = require("../hardware/probeInventory");
const { probeFamily } = require("../hardware/probeConnection");
const {
    discoverNearDapProbes,
    discoverNearDapWifiProbes,
    canonicalPortKey,
    portFromNearDapDeviceId
} = require("../nearDapDiscovery");
const { normalizeSerialPortName } = require("../nearDapSerial");
const { parseNearDapWifiHost } = require("../nearDapProtocol");
const { configuredBackend } = require("./hardwareBackend");
const {
    describeTargetIdentity,
    describeTargetCore,
    sameTarget,
    targetMatchesModel
} = require("../chip/targetIdentity");
const { CACHE_KEYS } = require("../cacheKeys");
const { DEBUGGER_LIST } = require("./targetCatalog");
const { PROBE_OPERATIONS } = require("../probeCoordinator");
// Operations that hold the workspace's probe; the refresh's own chip reads do not.
const PROBE_OPERATIONS_IN_USE = PROBE_OPERATIONS.filter((name) => name !== "targetScan");
const JLINK_DRIVER_WARNING_IGNORED_KEY = "mcu.jlinkDriverWarningIgnored";

// The sidebar's connected probe list: the inventory monitor, the chip each listed probe reads, the workspace's probe
// selection, and the J-Link USB driver warning and switch. host is the MainViewProvider.
class ConnectedProbes {
    /**
     * @param {any} host
     * @param {{ vscode: any, listProbes: Function, listNearDap?: Function, listNearDapWifi?: Function }} modules Taken from the provider module, so tests can replace
     *     them through loadProvider.
     */
    constructor(host, { vscode, listProbes, listNearDap, listNearDapWifi }) {
        this.host = host;
        this._vscode = vscode;
        this._listProbes = listProbes;
        this._listNearDap = listNearDap || null;
        this._listNearDapWifi = listNearDapWifi || null;
        this._wifiTelemetry = new Map();
        this.inventoryService = null;
        this.monitor = null;
        this.driverSwitching = false;
        this.lastMessage = "";
    }
    recordNearDapWifiTelemetry(info) {
        if (!info || typeof info !== "object") return;
        const endpoint = String(info.endpoint || info.host || "").trim();
        if (!endpoint) return;
        const prev = this._wifiTelemetry.get(endpoint) || {};
        this._wifiTelemetry.set(endpoint, {
            ...prev,
            ...(info.mac ? { mac: String(info.mac).toUpperCase() } : {}),
            ...(typeof info.rssi === "number" && info.rssi < 0 ? { rssi: info.rssi } : {}),
            ...(Number.isInteger(info.channel) && info.channel > 0 ? { channel: info.channel } : {}),
            ...(info.fwVersion ? { fwVersion: info.fwVersion } : {}),
            ...(info.gitSha ? { gitSha: info.gitSha } : {}),
            updatedAt: Date.now()
        });
    }
    _nearDapConfig() {
        return this._vscode?.workspace?.getConfiguration?.("emberprobe");
    }
    _nearDapPort() {
        return normalizeSerialPortName(this._nearDapConfig()?.get?.("nearDap.port", "") || "");
    }
    _nearDapMode() {
        const mode = String(this._nearDapConfig()?.get?.("nearDap.mode", "sle") || "sle")
            .trim()
            .toLowerCase();
        return mode === "wired" ? "wired" : mode === "wifi" ? "wifi" : "sle";
    }
    _nearDapWifiTarget() {
        const raw = String(this._nearDapConfig()?.get?.("nearDap.wifiHost", "") || "").trim();
        if (!raw) return null;
        try {
            return parseNearDapWifiHost(raw);
        } catch {
            return null;
        }
    }
    _nearDapWifiDevice(activeInfo = null) {
        const target = this._nearDapWifiTarget();
        if (!target || this._nearDapMode() !== "wifi") return null;
        const cached = this._wifiTelemetry.get(target.canonical) || this._wifiTelemetry.get(target.host) || {};
        const sameWifiSession =
            activeInfo?.wifi && activeInfo.wifiHost === target.host && activeInfo.wifiPort === target.port;
        const wifiRssi =
            sameWifiSession && typeof activeInfo.wifiRssi === "number" && activeInfo.wifiRssi < 0
                ? activeInfo.wifiRssi
                : typeof cached.rssi === "number" && cached.rssi < 0
                  ? cached.rssi
                  : null;
        return {
            id: `near-dap:wifi:${target.canonical}`,
            family: "near-dap",
            name: `Near-DAP (Wi-Fi · ${target.address})`,
            serial: target.canonical,
            trustedSerial: target.canonical,
            port: "",
            localMac: (sameWifiSession && activeInfo.peerMac) || cached.mac || "",
            wifiHost: target.host,
            wifiPort: target.port,
            wifiEndpoint: target.canonical,
            wifiAddress: target.address,
            connectionMode: "wifi",
            linkState: "READY",
            txPhy: "WIFI",
            wifiState: "READY",
            wifiRssi,
            fwVersion: (sameWifiSession && activeInfo.fwVersion) || cached.fwVersion || "",
            gitSha: (sameWifiSession && activeInfo.gitSha) || cached.gitSha || "",
            swdOwner: sameWifiSession ? activeInfo.swdOwner || "WIFI" : "NONE",
            transportKind: "tcp"
        };
    }
    _canScanNearDap() {
        if (typeof this._listNearDap === "function") return true;
        return this.inventory().listProbes === defaultListProbes && this._vscode?.env?.appName !== "Test";
    }
    _activeNearDapSession() {
        const candidates = [this.host._sampling?.session, this.host._agentOps?.readSession];
        return candidates.find((session) => session?.options?.backendId === "near-dap" && !session.stopped) || null;
    }
    async _scanNearDap(options = {}) {
        const activeSession = this._activeNearDapSession();
        const activeInfo = activeSession?.stats?.()?.nearDapLink || null;
        const wifiTarget = this._nearDapMode() === "wifi" ? this._nearDapWifiTarget() : null;
        const canScanWifi =
            Boolean(wifiTarget) &&
            (typeof this._listNearDapWifi === "function" ||
                (typeof this._listNearDap !== "function" && this._canScanNearDap()));
        if (canScanWifi && !this.host._probeCoordinator?.isActive?.("nearDapSetup")) {
            const discoverWifi = this._listNearDapWifi || discoverNearDapWifiProbes;
            try {
                const probes = await discoverWifi({ timeoutMs: 300 });
                for (const p of Array.isArray(probes) ? probes : []) {
                    this.recordNearDapWifiTelemetry(p);
                }
            } catch {
                // Ignore transient LAN discovery errors; keep cached telemetry.
            }
        }
        const wifiDevice = this._nearDapWifiDevice(activeInfo);
        const extra = wifiDevice ? [wifiDevice] : [];
        if (!this._canScanNearDap() || this.host._probeCoordinator?.isActive?.("nearDapSetup")) return extra;
        const cfg = this._nearDapConfig();
        const configuredPort = this._nearDapPort();
        const highBaudrate = Number(cfg?.get?.("nearDap.baudrate", 2000000)) || 2000000;
        const busyPorts = [];
        if (activeSession?.options?.port) busyPorts.push(activeSession.options.port);
        if (
            configuredPort &&
            configuredPort.toLowerCase() !== "auto" &&
            this.host._probeCoordinator?.isActive?.("chipInfo")
        ) {
            busyPorts.push(configuredPort);
        }
        const extraPorts = configuredPort && configuredPort.toLowerCase() !== "auto" ? [configuredPort] : [];
        const discover = this._listNearDap || discoverNearDapProbes;
        try {
            const found = await discover({
                force: options.force === true,
                highBaudrate,
                busyPorts,
                extraPorts,
                activeInfo
            });
            return [...extra, ...(Array.isArray(found) ? found : [])];
        } catch {
            return extra;
        }
    }

    async detectNearDapPort(force) {
        if (this._nearDapMode() === "wifi" || !this.host._backendRouter?.getBackend?.("near-dap")) {
            return { port: "", ambiguous: false };
        }
        const serial = (await this._scanNearDap({ force })).filter((device) => device.port);
        return { port: serial.length === 1 ? serial[0].port : "", ambiguous: serial.length > 1 };
    }

    async _clearNearDapSelection() {
        const config = this._nearDapConfig();
        const scope = this._vscode.ConfigurationTarget?.Workspace ?? 2;
        if (this._nearDapPort()) await config.update("nearDap.port", "", scope);
        if (this._nearDapMode() === "wifi") await config.update("nearDap.mode", "sle", scope);
    }

    async selectInterface() {
        const host = this.host;
        host._assertConnectionEditable({ debugger: true });
        const { interfaces } = await host._availableOpenOcdScripts();
        const debuggers = interfaces.length ? interfaces : DEBUGGER_LIST;
        const nearDapDevices = host._backendRouter?.getBackend?.("near-dap") ? await this._scanNearDap() : [];
        const nearDapItems = nearDapDevices.map((device) => ({
            label: device.wifiEndpoint ? `Near-DAP · ${host._t("neardap.mode.wifi")}` : `Near-DAP (${device.port})`,
            description: device.wifiEndpoint
                ? device.wifiAddress || device.wifiEndpoint
                : [
                      device.linkState === "READY" ? host._t("neardap.link.ready") : host._t("neardap.usbConnected"),
                      device.localMac
                  ]
                      .filter(Boolean)
                      .join(" · "),
            deviceId: device.id
        }));
        const picked = await this._vscode.window.showQuickPick(
            [...nearDapItems, ...debuggers.map((label) => ({ label, deviceId: "" }))],
            { placeHolder: host._t("msg.searchDebugger") }
        );
        if (!picked) return null;
        if (picked.deviceId) {
            await this.select(picked.deviceId);
            return true;
        }
        host._assertConnectionEditable({ debugger: picked.label });
        await this._clearNearDapSelection();
        await host._context.workspaceState.update(CACHE_KEYS.debugger, picked.label);
        host._sampling.clearAdaptiveSpeedMemory();
        host._sampling.broadcastSamplingSpeedState();
        await host._showDebuggerConfig();
        await this.refresh();
        return true;
    }
    _mergeNearDapDevices(inventory, nearDapDevices) {
        if (!nearDapDevices.length) return inventory;
        const base = inventory || { available: true, devices: [] };
        const existing = Array.isArray(base.devices) ? base.devices : [];
        const seen = new Set(existing.map((device) => device.id));
        const added = nearDapDevices.filter((device) => device?.id && !seen.has(device.id));
        if (!added.length) return base;
        return {
            ...base,
            available: true,
            devices: [...existing, ...added]
        };
    }
    inventory() {
        // Created on first use; recently switched J-Link drivers are reconciled into every scan.
        if (!this.inventoryService)
            this.inventoryService = new ProbeInventoryService({
                listProbes: this._listProbes,
                reconcile: (inventory) => this.host._probeDriverService.reconcileInventory(inventory)
            });
        return this.inventoryService;
    }
    async scan(options = {}) {
        const nearDapPromise = this._scanNearDap(options);
        if (this.host._samplingConfiguration?.status().backend !== "probe-rs") {
            const [{ inventory }, nearDapDevices] = await Promise.all([this.inventory().scan(), nearDapPromise]);
            return this._mergeNearDapDevices(inventory, nearDapDevices);
        }
        const systemPromise = this.inventory().scan();
        try {
            const cwd = this.host._commandContext().cwd;
            const listProbes = this.host._nativeSamplingService.listProbes;
            let nativeInventory;
            if (typeof this.host._nativeSamplingService.listProbesWithSystem === "function") {
                nativeInventory = await this.host._nativeSamplingService.listProbesWithSystem(
                    cwd,
                    systemPromise.then(({ inventory }) => inventory)
                );
            } else {
                const { inventory } = await systemPromise;
                nativeInventory = await listProbes.call(this.host._nativeSamplingService, cwd, inventory);
            }
            return this._mergeNearDapDevices(nativeInventory, await nearDapPromise);
        } catch (error) {
            const { inventory } = await systemPromise.catch(() => ({ inventory: {} }));
            if (error.code !== "PROBE_RS_NOT_INSTALLED") console.error("probe-rs inventory:", error.message);
            return this._mergeNearDapDevices({ ...inventory, available: false, devices: [] }, await nearDapPromise);
        }
    }
    selection() {
        if (this._selection?.state !== this.host._context.workspaceState)
            this._selection = new ProbeSelectionStore(this.host._context.workspaceState);
        return this._selection;
    }
    assertDriverIdle({ releasingExternalHold = false } = {}) {
        if (!releasingExternalHold) this.host._externalDebug?.assertPhysicalAvailable();
        if (this.driverSwitching)
            throw Object.assign(new Error("J-Link USB driver change is still in progress"), {
                code: "PROBE_DRIVER_BUSY"
            });
    }
    stopMonitor() {
        if (this.monitor) clearTimeout(this.monitor.timer);
        this.monitor = null;
        this._revision = (this._revision || 0) + 1;
    }
    // Lists every connected probe while the sidebar is visible, whatever interface script is selected.
    startMonitor() {
        if (
            !this.host._sidebarReady ||
            !this.host._webviewView ||
            this.host._webviewView.visible === false ||
            this.host._shutdownPromise ||
            this.monitor
        )
            return;
        const monitor = { timer: null };
        this.monitor = monitor;
        this.inventory().resetBackoff();
        const poll = async () => {
            if (this.monitor !== monitor) return;
            try {
                await this.refresh();
            } catch (error) {
                console.error("Probe inventory check failed:", error.message);
            } finally {
                // Wait after each completed read-only scan; slow enumeration must not pile up requests.
                if (this.monitor === monitor) {
                    monitor.timer = setTimeout(poll, this.inventory().pollDelay());
                    monitor.timer.unref();
                }
            }
        };
        void poll();
    }
    view(inventory) {
        const debuggerCfg = this.host._context.workspaceState.get(CACHE_KEYS.debugger) || "";
        const mcuCore = this.host._context.workspaceState.get(CACHE_KEYS.mcuCore) || "";
        const probeSerial = "";
        const successfulConnection = this.selection().get();
        const service = this.host._probeConnectionService;
        const view = {
            debugger: debuggerCfg,
            ...this.inventory().describe({ probe: debuggerCfg, probeSerial, successfulConnection }, inventory)
        };
        // Target chips come from operations; without the connection service there are none to show.
        if (!service) return view;
        Object.assign(view, service.describeTargetState(mcuCore));
        const automatic = service.isAutomatic({ probeSerial, debugger: debuggerCfg }, successfulConnection);
        const expected = automatic ? service.expectedTarget(mcuCore, successfulConnection) : null;
        const readings = new Map(
            (inventory?.devices || []).map((device) => [device.id, service.targetReading(device)])
        );
        view.devices = view.devices.map((device) =>
            readings.get(device.id)
                ? {
                      ...device,
                      targetLabel: describeTargetIdentity(readings.get(device.id), mcuCore),
                      targetCore: describeTargetCore(readings.get(device.id))
                  }
                : device
        );
        // Several probes of one family: show the one the next operation would pick, as pickByTarget does: the probe
        // automatic mode last found the recorded chip on, or without a record the only one with the configured model.
        if (automatic && view.state === "ambiguous") {
            const candidates = view.devices.filter((device) => device.matchesDebugger && device.selectable);
            const matches = candidates.filter((device) => {
                const reading = readings.get(device.id);
                if (!reading) return false;
                return expected
                    ? sameTarget(reading, expected, mcuCore)
                    : targetMatchesModel(reading, mcuCore) === true;
            });
            if (matches.length === 1)
                Object.assign(view, {
                    state: "selected",
                    source: "target-chip",
                    deviceId: matches[0].id,
                    probeSerial: matches[0].trustedSerial,
                    error: null,
                    devices: view.devices.map((device) => ({ ...device, selected: device.id === matches[0].id }))
                });
        }
        // The probe an operation holds is in use; its chip is shown again once the operation ends.
        if (view.state === "selected" && this.host._probeCoordinator?.anyActive(PROBE_OPERATIONS_IN_USE))
            view.devices = view.devices.map((device) =>
                device.id === view.deviceId && device.targetLabel
                    ? { ...device, targetLabel: "", targetCore: "" }
                    : device
            );
        const nearDapMode = this._nearDapMode();
        const nearDapWifiTarget = nearDapMode === "wifi" ? this._nearDapWifiTarget() : null;
        const configuredNearDapPort = nearDapMode === "wifi" ? "" : this._nearDapPort();
        if (nearDapWifiTarget) {
            const wifiId = `near-dap:wifi:${nearDapWifiTarget.canonical}`;
            const matched = view.devices.find((device) => device.id === wifiId) || null;
            if (matched) {
                Object.assign(view, {
                    family: "near-dap",
                    nearDapMode: "wifi",
                    state: "selected",
                    source: "setting",
                    deviceId: matched.id,
                    probeSerial: nearDapWifiTarget.address,
                    error: null,
                    devices: view.devices.map((device) => ({
                        ...device,
                        ...(device.family === "near-dap" ? { connectionMode: device.wifiEndpoint ? "wifi" : "" } : {}),
                        matchesDebugger: device.id === matched.id,
                        selected: device.id === matched.id
                    }))
                });
            }
        } else if (configuredNearDapPort) {
            const nearDapDevices = view.devices.filter((device) => device.family === "near-dap" && device.port);
            const isAuto = configuredNearDapPort.toLowerCase() === "auto";
            const wantedKey = canonicalPortKey(configuredNearDapPort);
            const matched = isAuto
                ? nearDapDevices.length === 1
                    ? nearDapDevices[0]
                    : null
                : nearDapDevices.find((device) => canonicalPortKey(device.port) === wantedKey) || null;
            if (matched) {
                Object.assign(view, {
                    family: "near-dap",
                    nearDapMode,
                    state: "selected",
                    source: "setting",
                    deviceId: matched.id,
                    probeSerial: matched.trustedSerial || matched.port,
                    error: null,
                    devices: view.devices.map((device) => ({
                        ...device,
                        ...(device.family === "near-dap"
                            ? { connectionMode: device.id === matched.id ? nearDapMode : "" }
                            : {}),
                        matchesDebugger: device.id === matched.id,
                        selected: device.id === matched.id
                    }))
                });
            } else {
                Object.assign(view, {
                    family: "near-dap",
                    nearDapMode,
                    state: isAuto && nearDapDevices.length > 1 ? "ambiguous" : "absent",
                    source: "setting",
                    deviceId: "",
                    probeSerial: isAuto ? "" : configuredNearDapPort,
                    error: {
                        code: isAuto && nearDapDevices.length > 1 ? "NEARDAP_AMBIGUOUS_PORT" : "NEARDAP_NOT_FOUND",
                        i18nKey: isAuto && nearDapDevices.length > 1 ? "neardap.ambiguousPort" : "neardap.notFound",
                        message:
                            isAuto && nearDapDevices.length > 1
                                ? "Multiple Near-DAP serial probes found; pick one in sidebar"
                                : `Near-DAP probe not found (${configuredNearDapPort})`
                    },
                    devices: view.devices.map((device) => ({
                        ...device,
                        ...(device.family === "near-dap" ? { connectionMode: "" } : {}),
                        selected: false
                    }))
                });
            }
        }
        return view;
    }
    // Refresh reads the chip on each listed probe the extension can open on its own. Nothing is read while a probe
    // operation runs; a probe another program holds cannot be opened and keeps no reading, so neither shows a chip.
    async readTargets(origin = "") {
        if (origin !== "user") return false;
        if (
            this.host._samplingConfiguration?.status().backend === "probe-rs" ||
            this._nearDapPort() ||
            (this._nearDapMode() === "wifi" && this._nearDapWifiTarget())
        ) {
            await this.host.readChipInfoAction();
            return true;
        }
        return (await this.scanTargets({}, { interactive: true })).state === "complete";
    }
    /** @param {{ context?: { aborted: boolean }, interactive?: boolean }} [options] */
    async scanTargets(params = {}, options = {}) {
        const { context, interactive = false } = options;
        if (
            Object.keys(params).some((key) => key !== "deviceId") ||
            (params.deviceId !== undefined && !validation.connectedProbeId(params.deviceId))
        )
            throw Object.assign(new Error("Pass a deviceId returned by probe.list"), {
                code: "PROBE_SELECTION_INVALID"
            });
        const unavailable = (reason) => ({ state: "unavailable", reason, devices: [] });
        if (this.host._samplingConfiguration?.status().backend === "probe-rs")
            return unavailable("BACKEND_UNSUPPORTED");
        const service = this.host._probeConnectionService;
        const state = this.host._context.workspaceState;
        const target = state.get(CACHE_KEYS.mcuCore) || "";
        if (!target) return unavailable("CONFIG_INCOMPLETE");
        if (!service?.identifyTarget) return unavailable("PROBE_TARGET_SCAN_UNAVAILABLE");
        if (this.driverSwitching) return unavailable("PROBE_DRIVER_BUSY");
        if (this.host._probeCoordinator.anyActive()) return unavailable("PROBE_BUSY");
        const { inventory } = await this.inventory().scan();
        const view = this.view(inventory);
        // A custom interface script opens its own device; that script shows only the selected one.
        const scriptChooses = view.state === "script";
        const listed = scriptChooses ? view.devices.filter((device) => device.selected) : view.devices;
        const devices = new Map((inventory?.devices || []).map((device) => [device.id, device]));
        const probes = listed.flatMap((device) => {
            if (params.deviceId !== undefined && params.deviceId !== device.id) return [];
            const probe = scriptChooses || device.matchesDebugger ? view.debugger : device.defaultConfig;
            if (!probe || !devices.has(device.id) || !(scriptChooses || device.selectable)) return [];
            const probeSerial = scriptChooses ? "" : device.trustedSerial || "";
            return [{ device: devices.get(device.id), probe, probeSerial }];
        });
        if (!probes.length) return unavailable("NO_ELIGIBLE_PROBES");
        if (this.host._probeCoordinator.anyActive()) return unavailable("PROBE_BUSY");
        const configuredPath = () =>
            this._vscode.workspace.getConfiguration("emberprobe").get("openocdPath", "openocd");
        const configured = configuredPath();
        const executable = await this.host._resolveOpenOcdPath(configured, interactive);
        if (!executable) return unavailable("OPENOCD_NOT_READY");
        if (context?.aborted) return unavailable("PROBE_TARGET_SCAN_CANCELLED");
        if (
            state.get(CACHE_KEYS.mcuCore) !== target ||
            (state.get(CACHE_KEYS.debugger) || "") !== view.debugger ||
            configuredPath() !== configured
        )
            return unavailable("PROBE_CONFIGURATION_CHANGED");
        let lease;
        try {
            this.assertDriverIdle();
            lease = this.host._probeCoordinator.acquire("targetScan");
        } catch (error) {
            return unavailable(error.code || "PROBE_BUSY");
        }
        let readings;
        try {
            readings = await service.readListedTargets(probes, {
                executable,
                target,
                cwd: this.host._commandContext().cwd
            });
        } finally {
            lease.release();
        }
        if (!interactive) await this.refresh();
        return {
            state: "complete",
            target,
            devices: readings.map(([deviceId, identity, reason]) => ({
                deviceId,
                identity,
                targetLabel: identity ? describeTargetIdentity(identity, target) : "",
                targetCore: identity ? describeTargetCore(identity) : "",
                ...(reason ? { reason } : {})
            }))
        };
    }
    // Non-USB / wireless / network / serial endpoints reported by registered hardware backends.
    async discoverEndpoints(context = {}) {
        if (!this.host._backendRouter?.discoverEndpoints) return [];
        return this.host._backendRouter.discoverEndpoints(context);
    }
    // The connected device the workspace's next operation would use, or "" when none is selected.
    async selectedDeviceId() {
        const view = this.view(await this.scan());
        return view.state === "selected" ? view.deviceId : "";
    }
    // The list's card shows each J-Link's driver and switches it; only an operation the driver blocks notifies.
    async refresh(options = {}) {
        if (this.driverSwitching) return null;
        const revision = (this._revision = (this._revision || 0) + 1);
        const inventory = await this.scan(options);
        if (this.driverSwitching || revision !== this._revision) return null;
        const view = this.view(inventory);
        const message = JSON.stringify({ type: "connectedProbes", ...view });
        // Rebuilding the list would close a dropdown the user has open; only post changes.
        if (message !== this.lastMessage) {
            this.lastMessage = message;
            this.host._webviewView?.webview.postMessage(JSON.parse(message));
        }
        return view;
    }
    // Opens the sidebar's connected probe list where the user picks the probe an operation could not choose.
    reveal() {
        this.host._webviewView?.show?.(true);
        this.host._webviewView?.webview.postMessage({ type: "revealConnectedProbes" });
        this.refresh().catch((error) => console.error("Probe list refresh failed:", error.message));
    }
    async selectForAgent(params) {
        if (!params || !validation.connectedProbeId(params.deviceId) || Object.keys(params).length !== 1)
            throw Object.assign(new Error("Pass the exact deviceId from probe.list"), {
                code: "PROBE_SELECTION_INVALID"
            });
        const view = await this.select(params.deviceId);
        return { deviceId: view?.deviceId || "", probe: view?.debugger || "", state: view?.state || "unknown" };
    }
    // Makes a connected device the workspace's probe. A device of another family also switches the interface
    // script to that family's default, so the list and the next operation never disagree.
    select(deviceId) {
        if (!this._selectPending) {
            const p = this._select(deviceId).finally(() => {
                if (this._selectPending === p) this._selectPending = null;
            });
            this._selectPending = p;
            return p;
        }
        const next = this._selectPending.then(
            () => this._select(deviceId),
            () => this._select(deviceId)
        );
        const tracked = next.finally(() => {
            if (this._selectPending === tracked) this._selectPending = null;
        });
        this._selectPending = tracked;
        return next;
    }
    async _select(deviceId) {
        if (deviceId !== "" && !validation.connectedProbeId(deviceId))
            throw Object.assign(new Error("Invalid connected probe"), { code: "PROBE_SELECTION_INVALID" });
        this.host._assertConnectionEditable({ probeSerial: true });
        const store = this.selection();
        this.inventory().resetBackoff();
        if (!deviceId) {
            await store.clear();
            await this._clearNearDapSelection();
            this.host._probeConnectionService.clearTargetMismatch();
            this._selectionChanged();
            return (await this.refresh()) || this.view((await this.inventory().scan()).inventory);
        }
        const generation = this.host._samplingConfiguration?.currentGeneration?.();
        const inventory = await this.scan();
        if (generation !== undefined) this.host._samplingConfiguration.assertGeneration(generation);
        const view = this.view(inventory);
        const device = view.devices.find((item) => item.id === deviceId);
        if (!device)
            throw Object.assign(new Error("The selected probe is no longer connected"), {
                code: "PROBE_SELECTED_NOT_FOUND",
                i18nKey: "probe.selectionGone"
            });
        if (device.family === "near-dap") {
            const wsTarget = this._vscode.ConfigurationTarget?.Workspace ?? 2;
            const cfg = this._nearDapConfig();
            if (device.wifiEndpoint) {
                this.host._assertConnectionEditable({ "nearDap.wifiHost": device.wifiEndpoint });
                if (configuredBackend(cfg) !== "openocd") {
                    await cfg?.update?.("backend", "openocd", wsTarget);
                }
                await cfg?.update?.("nearDap.wifiHost", device.wifiEndpoint, wsTarget);
                await cfg?.update?.("nearDap.mode", "wifi", wsTarget);
            } else {
                const port = device.port || portFromNearDapDeviceId(device.id);
                this.host._assertConnectionEditable({ "nearDap.port": port });
                if (configuredBackend(cfg) !== "openocd") {
                    await cfg?.update?.("backend", "openocd", wsTarget);
                }
                if (this._nearDapMode() === "wifi") {
                    await cfg?.update?.("nearDap.mode", "sle", wsTarget);
                }
                await cfg?.update?.("nearDap.port", port, wsTarget);
            }
            if (store.get()?.source === "user") await store.clear();
            this._selectionChanged();
            this.host.connectionConfigurationChanged?.();
            return (await this.refresh()) || this.view(inventory);
        }
        if (view.state === "script")
            throw Object.assign(new Error("The interface script selects its own device"), {
                code: "PROBE_SELECTION_LOCKED",
                i18nKey: "probe.scriptDecides"
            });
        if (
            !device.selectable ||
            !device.defaultConfig ||
            inventory.devices.find((item) => item.id === deviceId)?.nativeAmbiguous
        )
            throw Object.assign(new Error("This probe cannot be selected"), {
                code: "PROBE_SELECTION_REQUIRED",
                i18nKey: device.reasonKey || "probe.noDefaultConfig"
            });
        const current = view.debugger;
        const probe = probeFamily({ probe: current }) === device.family ? current : device.defaultConfig;
        this.host._assertConnectionEditable({ probeSerial: true });
        await this._clearNearDapSelection();
        if (probe !== current) await this.host._context.workspaceState.update(CACHE_KEYS.debugger, probe);
        try {
            // Without a trusted serial the device is the only one of its family and is chosen as the unique device,
            // so only an earlier pick is forgotten; a chip recorded in automatic mode stays for that script.
            if (device.trustedSerial)
                await store.set({
                    probe,
                    probeSerial: device.trustedSerial,
                    family: device.family,
                    deviceId: device.id,
                    source: "user"
                });
            else if (store.get()?.source === "user") await store.clear();
        } catch (error) {
            if (probe !== current)
                await this.host._context.workspaceState.update(CACHE_KEYS.debugger, current || undefined);
            throw error;
        }
        this._selectionChanged();
        // The card's tooltip announced the script it switches to; the configuration row shows it.
        if (probe !== current) await this.host._showDebuggerConfig();
        return (await this.refresh()) || this.view(inventory);
    }
    _selectionChanged() {
        this.host._resolvedProbeConnection = null;
        this.host._probeConnectionService?.markConfigurationChanged?.([
            this.host._sampling?.session,
            this.host.debugLaunch?.managedServer,
            this.host._agentOps?.readSession,
            this.host._debugBridge?.activeSession
        ]);
        this.host._sampling?.clearAdaptiveSpeedMemory();
        this.host._sampling?.broadcastSamplingSpeedState();
    }
    _logDriverDiagnostics(target) {
        if (!target.interfaces?.length) return;
        if (!this.host._chipOutput) {
            this.host._chipOutput = this._vscode.window.createOutputChannel(this.host._t("diag.channelName"));
            this.host._context.subscriptions?.push(this.host._chipOutput);
        }
        this.host._chipOutput.appendLine(
            `[EmberProbe] J-Link USB driver not switchable (${target.driverReason || target.driverKind}): ` +
                `device=${target.deviceId || ""}, serial=${target.probeSerial || ""}`
        );
        for (const item of target.interfaces)
            this.host._chipOutput.appendLine(
                `  ${item.instanceId} | ${item.name} | service=${item.service} | ` +
                    `provider=${item.driverProvider} | inf=${item.driverInf}`
            );
    }
    // `target` identifies the exact J-Link the warning is about: instanceId, deviceId, probeSerial and driverKind.
    showDriverWarning(target = {}) {
        if (
            process.platform !== "win32" ||
            this.host._context.workspaceState.get(JLINK_DRIVER_WARNING_IGNORED_KEY) === true ||
            this._driverWarningPending
        )
            return;
        // Only a verified SEGGER binding of a uniquely identified interface can be switched by the helper.
        const switchable = !target.driverKind || target.driverKind === "repair";
        const switchDriver = this.host._t("probe.switchToWinUsb");
        const ignore = this.host._t("probe.ignoreDriverWarning");
        const probe = target.probeSerial ? `J-Link ${target.probeSerial}` : "J-Link";
        if (!switchable) this._logDriverDiagnostics(target);
        const message = switchable
            ? this.host._t("probe.winusbRequired", { probe })
            : this.host._t("probe.driverNotSwitchableWarning", {
                  probe,
                  reason: this.host._t(target.driverReasonKey || "probe.driverReasonInterface")
              });
        // Do not hold the failed operation's probe lease while waiting for a notification response.
        this._driverWarningPending = Promise.resolve(
            switchable
                ? this._vscode.window.showWarningMessage(message, switchDriver, ignore)
                : this._vscode.window.showWarningMessage(message, ignore)
        )
            .then(async (selected) => {
                if (selected === ignore)
                    await this.host._context.workspaceState.update(JLINK_DRIVER_WARNING_IGNORED_KEY, true);
                else if (switchable && selected === switchDriver) {
                    await new Promise((resolve) => setImmediate(resolve));
                    await this.changeDriver("winusb", target);
                }
            })
            .catch((error) => {
                if (this.host._notices.get("config", "probe-driver")?.level !== "error")
                    this.host._notices.notify("config", "probe-driver", {
                        level: "error",
                        titleKey: "notice.driverSwitchFailed",
                        error
                    });
            })
            .finally(() => {
                this._driverWarningPending = null;
            });
        return this._driverWarningPending;
    }
    // Driver install/restore progress shows next to the J-Link driver choice instead of the footer.
    notifyDriverStatus(status) {
        const busy = status.state === "installing" || status.state === "restoring";
        const done = status.state === "ready" || status.state === "restored";
        if (!busy && !done && status.state !== "error") return;
        const keys = {
            installing: "probe.driverInstalling",
            ready: "probe.driverReady",
            restoring: "probe.driverRestoring",
            restored: "probe.driverRestored"
        };
        this.host._notices.notify(
            "config",
            "probe-driver",
            status.state === "error"
                ? { level: "error", titleKey: "notice.driverSwitchFailed", message: status.message || "" }
                : { level: done ? "success" : "info", busy, key: keys[status.state] }
        );
    }
    // `target.deviceId` pins the J-Link: the sidebar passes the device its driver control belongs to and a
    // notification the device its blocked operation resolved, so a newly attached probe is never switched instead.
    // Without a target the J-Link is resolved from the workspace selection.
    async changeDriver(driver, target = null) {
        if (driver !== "winusb" && driver !== "segger")
            throw Object.assign(new Error("Invalid J-Link USB driver choice"), { code: "PROBE_DRIVER_INVALID_CHOICE" });
        // Each attempt reports its own outcome in the driver notice.
        this.host._notices.clear("config", "probe-driver");
        this.assertDriverIdle();
        this.host._assertConnectionEditable({ probeSerial: true });
        const lease = this.host._probeCoordinator.acquire("driverSwitch");
        this.driverSwitching = true;
        this._revision = (this._revision || 0) + 1;
        const resolveTarget = (inventory) => {
            const resolved = resolveJlinkDriverTarget(
                inventory,
                "",
                this.selection().get(),
                target?.deviceId ? target : null
            );
            if (resolved.error) throw resolved.error;
            return resolved.choice;
        };
        try {
            this.host._webviewView?.webview.postMessage({ type: "probeDriverSwitch", busy: true });
            const choice = resolveTarget((await this.inventory().scan()).inventory);
            if (target?.instanceId && choice.instanceId !== target.instanceId)
                throw Object.assign(new Error("The selected J-Link changed; select its USB driver in the sidebar"), {
                    code: "PROBE_DRIVER_SELECTION_CHANGED",
                    i18nKey: "probe.driverSelectionChanged"
                });
            if (choice.driver === driver) return;
            const result =
                driver === "winusb"
                    ? await this.host._probeDriverService.ensure(choice.connection)
                    : await this.host._probeDriverService.restore(choice.connection);
            let verified;
            try {
                verified = resolveTarget(driver === "winusb" ? result.inventory : result);
            } catch {
                verified = null;
            }
            if (verified?.driver !== driver || verified.instanceId !== choice.instanceId)
                throw Object.assign(new Error("The selected J-Link driver could not be verified after switching"), {
                    code: "PROBE_DRIVER_VERIFY_FAILED"
                });
            // The user chose SEGGER in the card, which shows it; an operation it blocks still notifies.
            this.host._resolvedProbeConnection = null;
        } finally {
            this.driverSwitching = false;
            lease.release();
            this.host._webviewView?.webview.postMessage({ type: "probeDriverSwitch", busy: false });
            this.refresh().catch((error) => console.error("Probe inventory check failed:", error.message));
        }
    }
}

module.exports = { ConnectedProbes };
