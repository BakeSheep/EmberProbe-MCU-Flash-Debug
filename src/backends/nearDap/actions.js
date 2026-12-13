"use strict";

const { normalizeSerialPortName } = require("../../nearDapSerial");
const {
    canonicalPortKey,
    discoverNearDapProbes,
    discoverNearDapWifiProbes,
    portFromNearDapDeviceId,
    resetNearDapDiscoveryCache
} = require("../../nearDapDiscovery");
const { classifyRssiLevel, normalizeNearDapPeer, parseNearDapWifiHost } = require("../../nearDapProtocol");
const {
    configureNearDapPeer,
    configureNearDapWifi,
    detectLocalLanIpv4s,
    identifyNearDapBoard,
    readNearDapBoardInfo,
    rebootNearDapBoard,
    scanNearDapTargets,
    stopNearDapWifi,
    unpairNearDapBoard,
    validateWifiProvisionParams
} = require("../../nearDapControl");
const { configuredBackend } = require("../../services/hardwareBackend");

/**
 * Interactive VS Code command flows for Near-DAP connection setup (NearLink wireless / USB wired / Wi-Fi),
 * explicit SLE pairing, and USB-assisted Wi-Fi provisioning.
 */
class NearDapActions {
    /**
     * @param {any} host
     * @param {{
     *   vscode: any,
     *   scanSerialBoards?: (options?: { force?: boolean }) => Promise<any[]>,
     *   recordWifiTelemetry?: (telemetry: any) => void,
     *   clearCache?: () => void,
     *   control?: {
     *     detectLocalLanIpv4s?: typeof detectLocalLanIpv4s,
     *     discoverNearDapWifiProbes?: typeof discoverNearDapWifiProbes,
     *     readNearDapBoardInfo?: typeof readNearDapBoardInfo,
     *     scanNearDapTargets?: typeof scanNearDapTargets,
     *     configureNearDapPeer?: typeof configureNearDapPeer,
     *     unpairNearDapBoard?: typeof unpairNearDapBoard,
     *     configureNearDapWifi?: typeof configureNearDapWifi,
     *     stopNearDapWifi?: typeof stopNearDapWifi,
     *     identifyNearDapBoard?: typeof identifyNearDapBoard,
     *     rebootNearDapBoard?: typeof rebootNearDapBoard
     *   }
     * }} modules
     */
    constructor(host, { vscode, scanSerialBoards, recordWifiTelemetry, clearCache, control = {} }) {
        this.host = host;
        this.vscode = vscode;
        this._scanSerialBoards = scanSerialBoards || null;
        this._recordWifiTelemetry = recordWifiTelemetry || null;
        this._clearCache = clearCache || null;
        this.control = {
            detectLocalLanIpv4s: control.detectLocalLanIpv4s || detectLocalLanIpv4s,
            discoverNearDapWifiProbes: control.discoverNearDapWifiProbes || discoverNearDapWifiProbes,
            readNearDapBoardInfo: control.readNearDapBoardInfo || readNearDapBoardInfo,
            scanNearDapTargets: control.scanNearDapTargets || scanNearDapTargets,
            configureNearDapPeer: control.configureNearDapPeer || configureNearDapPeer,
            unpairNearDapBoard: control.unpairNearDapBoard || unpairNearDapBoard,
            configureNearDapWifi: control.configureNearDapWifi || configureNearDapWifi,
            stopNearDapWifi: control.stopNearDapWifi || stopNearDapWifi,
            identifyNearDapBoard: control.identifyNearDapBoard || identifyNearDapBoard,
            rebootNearDapBoard: control.rebootNearDapBoard || rebootNearDapBoard
        };
    }

    _t(key, params) {
        return this.host._t(key, params);
    }

    _config() {
        return this.vscode.workspace.getConfiguration("emberprobe");
    }

    _workspaceTarget() {
        return this.vscode.ConfigurationTarget?.Workspace ?? 2;
    }

    _separator(label) {
        const kind = this.vscode.QuickPickItemKind?.Separator;
        return kind === undefined ? [] : [{ label, kind }];
    }

    _readState(config = this._config()) {
        const rawMode = String(config.get("nearDap.mode", "sle") || "sle")
            .trim()
            .toLowerCase();
        const mode = rawMode === "wired" ? "wired" : rawMode === "wifi" ? "wifi" : "sle";
        const port = normalizeSerialPortName(config.get("nearDap.port", ""));
        const wifiRaw = String(config.get("nearDap.wifiHost", "") || "").trim();
        let wifiTarget = null;
        if (wifiRaw) {
            try {
                wifiTarget = parseNearDapWifiHost(wifiRaw);
            } catch {
                wifiTarget = null;
            }
        }
        const isWifi = mode === "wifi" && Boolean(wifiTarget);
        const active = isWifi || Boolean(port);
        return { mode, port, wifiRaw, wifiTarget, isWifi, active };
    }

    _formatPortDisplay(port) {
        const clean = normalizeSerialPortName(port);
        return clean.toLowerCase() === "auto" ? this._t("neardap.portAutoShort") : clean;
    }

    _activeSummary(state) {
        if (!state.active) return "";
        if (state.isWifi) return `${this._t("neardap.mode.wifi")} · ${state.wifiTarget.address}`;
        return `${this._t(`neardap.mode.${state.mode}`)} · ${this._formatPortDisplay(state.port)}`;
    }

    _linkStatusText(device, mode = "sle") {
        if (mode === "wired") return this._t("neardap.usbConnected");
        const state = String(device?.linkState || "").toUpperCase();
        if (state === "READY") return this._t("neardap.link.ready");
        if (state === "CONNECTING") return this._t("neardap.link.connecting");
        if (state === "SCAN" || state === "ADV" || state === "IDLE") return this._t("neardap.link.waiting");
        return this._t("neardap.usbConnected");
    }

    _formatWifiProgress(state, ipv4, info = null) {
        const upper = String(state || "").toUpperCase();
        if (upper === "JOINING") return this._t("neardap.wifiStateJoining");
        if (upper === "DHCP") {
            return info?.rssi
                ? `${this._t("neardap.wifiStateDhcp")} (${info.rssi} dBm)`
                : this._t("neardap.wifiStateDhcp");
        }
        if (upper === "READY" && ipv4 && ipv4 !== "0.0.0.0") return this._t("neardap.wifiStateReady", { ipv4 });
        if (info?.reason && info.reason !== "NONE") {
            return `${this._t("neardap.wifiStateProgress", { state: state || "..." })} (${info.reason})`;
        }
        return this._t("neardap.wifiStateProgress", { state: state || "..." });
    }

    async _withProbe(task) {
        this.host._assertConnectionEditable({ "nearDap.mode": true });
        const lease = this.host._probeCoordinator.acquire("backendSetup");
        try {
            return await task();
        } finally {
            lease.release();
        }
    }

    async _ensureNearDapBackendSelected(config, targetScope) {
        if (configuredBackend(config, this.host._backendRegistry) !== "near-dap") {
            await config.update("backend", "near-dap", targetScope);
        }
    }

    async _refreshConfiguration() {
        this.host.connectionConfigurationChanged?.();
        await this.host._connectedProbes?.refresh?.({ force: true });
        await this.host.updateView?.();
    }

    async _withProgress(title, task, cancellable = false) {
        if (typeof this.vscode.window?.withProgress === "function") {
            const location = this.vscode.ProgressLocation?.Notification ?? 15;
            return this.vscode.window.withProgress({ location, title, cancellable }, task);
        }
        const dummyToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
        return task({ report() {} }, dummyToken);
    }

    async _listSerialBoards() {
        if (typeof this._scanSerialBoards === "function") {
            const found = (await this._scanSerialBoards({ force: true })) || [];
            return found.filter((device) => device?.port && device.transportKind !== "tcp");
        }
        const highBaudrate = Number(this._config().get("nearDap.baudrate", 2000000)) || 2000000;
        const found = (await discoverNearDapProbes({ force: true, highBaudrate }).catch(() => [])) || [];
        return found.filter((device) => device?.port && device.transportKind !== "tcp");
    }

    async _applySerialSelection(mode, port) {
        this.host._assertConnectionEditable({ "nearDap.mode": mode, "nearDap.port": port });
        const config = this._config();
        const targetScope = this._workspaceTarget();
        await this._ensureNearDapBackendSelected(config, targetScope);
        await config.update("nearDap.mode", mode, targetScope);
        await config.update("nearDap.port", port, targetScope);
        await this._refreshConfiguration();
        return true;
    }

    async _applyWifiSelection(canonicalHost) {
        this.host._assertConnectionEditable({ "nearDap.wifiHost": canonicalHost, "nearDap.mode": "wifi" });
        const config = this._config();
        const targetScope = this._workspaceTarget();
        await this._ensureNearDapBackendSelected(config, targetScope);
        await config.update("nearDap.wifiHost", canonicalHost, targetScope);
        await config.update("nearDap.mode", "wifi", targetScope);
        await this._refreshConfiguration();
        return true;
    }

    async _pickConnectionSerialPort(mode, boards, currentPort) {
        const items = [
            ...(boards.length
                ? [
                      ...this._separator(this._t("neardap.sectionDetectedBoards")),
                      ...boards.map((device) => {
                          const isCurrent = canonicalPortKey(device.port) === canonicalPortKey(currentPort);
                          const desc = [
                              this._linkStatusText(device, mode),
                              isCurrent ? this._t("neardap.currentPortBadge") : ""
                          ]
                              .filter(Boolean)
                              .join(" · ");
                          const detail = [
                              device.localMac ? this._t("neardap.cardTooltipMac", { mac: device.localMac }) : "",
                              mode === "sle" && device.pinnedMac
                                  ? this._t("neardap.cardTooltipPinned", { mac: device.pinnedMac })
                                  : ""
                          ]
                              .filter(Boolean)
                              .join(" · ");
                          return {
                              label: device.port,
                              description: desc,
                              ...(detail ? { detail } : {}),
                              kind: "port",
                              value: device.port,
                              picked: isCurrent
                          };
                      })
                  ]
                : []),
            ...this._separator(this._t("neardap.sectionOtherPort")),
            {
                label: this._t("neardap.autoPortLabel"),
                description: this._t("neardap.autoPortDesc"),
                kind: "port",
                value: "auto",
                picked: currentPort.toLowerCase() === "auto"
            },
            {
                label: this._t("neardap.manualPort"),
                description: this._t("neardap.manualPortDesc"),
                kind: "manual",
                value: "__manual__"
            }
        ];
        const picked = await this.vscode.window.showQuickPick(items, {
            title: this._t(mode === "wired" ? "neardap.pickWiredPortTitle" : "neardap.pickSlePortTitle"),
            placeHolder: this._t("neardap.pickPortPlaceholder")
        });
        if (!picked) return null;
        if (picked.kind === "port") return picked.value;
        if (typeof this.vscode.window?.showInputBox !== "function") {
            return boards[0]?.port || currentPort || "auto";
        }
        const entered = await this.vscode.window.showInputBox({
            title: this._t(mode === "wired" ? "neardap.pickWiredPortTitle" : "neardap.pickSlePortTitle"),
            prompt: this._t(boards.length ? "neardap.enterPortPrompt" : "neardap.enterPortEmptyHint"),
            placeHolder: process.platform === "win32" ? "COM17" : "/dev/ttyUSB0",
            value: currentPort && currentPort.toLowerCase() !== "auto" ? currentPort : boards[0]?.port || ""
        });
        if (entered === undefined) return null;
        return normalizeSerialPortName(entered) || null;
    }

    async _configureSerialMode(mode, { boards, contextPort, state }) {
        const sameActivePort = (port) =>
            state.active &&
            !state.isWifi &&
            state.mode === mode &&
            canonicalPortKey(state.port) === canonicalPortKey(port);
        let chosenPort = "";
        if (contextPort && !sameActivePort(contextPort)) {
            chosenPort = contextPort;
        } else if (!contextPort && boards.length === 1 && !sameActivePort(boards[0].port)) {
            chosenPort = boards[0].port;
        } else {
            chosenPort = await this._pickConnectionSerialPort(mode, boards, state.isWifi ? "" : state.port);
            if (!chosenPort) return null;
        }
        return this._applySerialSelection(mode, chosenPort);
    }

    async _configureWifiMode({ contextPort, state }) {
        const items = [
            ...(state.wifiTarget && !state.isWifi
                ? [
                      {
                          label: `$(check) ${this._t("neardap.wifiUseSaved", { address: state.wifiTarget.address })}`,
                          description: this._t("neardap.wifiUseSavedDesc"),
                          kind: "savedWifi",
                          value: "savedWifi",
                          host: state.wifiTarget.canonical
                      }
                  ]
                : []),
            {
                label: `$(search) ${this._t("neardap.wifiDiscoverItem")}`,
                description: this._t("neardap.wifiDiscoverDesc"),
                kind: "discoverWifi",
                value: "discoverWifi"
            },
            {
                label: `$(broadcast) ${this._t("neardap.wifiProvisionItem")}`,
                description: this._t("neardap.wifiProvisionDesc"),
                kind: "provisionWifi",
                value: "provisionWifi"
            },
            {
                label: `$(globe) ${this._t("neardap.wifiManualItem")}`,
                description: state.wifiTarget
                    ? this._t("neardap.wifiManualDescCurrent", { address: state.wifiTarget.address })
                    : this._t("neardap.wifiManualDesc"),
                kind: "manualWifi",
                value: "manualWifi"
            },
            ...(state.isWifi
                ? [
                      {
                          label: `$(debug-disconnect) ${this._t("neardap.wifiStopItem")}`,
                          description: this._t("neardap.wifiStopDesc"),
                          kind: "stopWifi",
                          value: "stopWifi"
                      }
                  ]
                : [])
        ];
        const picked = await this.vscode.window.showQuickPick(items, {
            title: this._t("neardap.wifiMenuTitle"),
            placeHolder: this._t("neardap.wifiMenuPlaceholder")
        });
        if (!picked) return null;
        if (picked.kind === "savedWifi") return this._applyWifiSelection(picked.host);
        if (picked.kind === "discoverWifi") return this.discoverWifiBoards();
        if (picked.kind === "provisionWifi") return this.configureWifi({ preferredPort: contextPort });
        if (picked.kind === "stopWifi") return this.stopWifi({ preferredPort: contextPort });
        if (typeof this.vscode.window?.showInputBox !== "function") {
            return state.wifiTarget ? this._applyWifiSelection(state.wifiTarget.canonical) : null;
        }
        const entered = await this.vscode.window.showInputBox({
            title: this._t("neardap.wifiMenuTitle"),
            prompt: this._t("neardap.enterWifiHostPrompt"),
            placeHolder: "192.168.1.50",
            value: state.wifiTarget?.address || state.wifiRaw || "",
            validateInput: (val) => {
                try {
                    const parsed = parseNearDapWifiHost(val);
                    return parsed ? null : this._t("err.NEARDAP_WIFI_HOST_INVALID");
                } catch {
                    return this._t("err.NEARDAP_WIFI_HOST_INVALID");
                }
            }
        });
        if (entered === undefined) return null;
        const parsed = parseNearDapWifiHost(entered);
        if (!parsed) return null;
        return this._applyWifiSelection(parsed.canonical);
    }

    /**
     * Unified, mode-first Near-DAP connection setup wizard (NearLink wireless, USB wired, Wi-Fi, pairing & tools).
     * @param {{ deviceId?: string, port?: string, transportKind?: string }} [context]
     */
    async configureConnection(context = {}) {
        this.host._assertConnectionEditable({ "nearDap.mode": true });
        const state = this._readState();
        const boards = await this._listSerialBoards();
        const isWifiCard = context?.transportKind === "tcp";
        const contextPort = isWifiCard
            ? ""
            : normalizeSerialPortName(context?.port || portFromNearDapDeviceId(context?.deviceId || ""));
        const contextBoard = contextPort
            ? boards.find((item) => canonicalPortKey(item.port) === canonicalPortKey(contextPort)) || null
            : null;
        const hintedPort = contextPort || (boards.length === 1 ? boards[0].port : "");
        const pinnedMac = contextBoard?.pinnedMac || (boards.length === 1 ? boards[0].pinnedMac : "");
        const activeSummary = this._activeSummary(state);

        const title =
            isWifiCard && state.wifiTarget
                ? this._t("neardap.configTitleTarget", { target: `Wi-Fi ${state.wifiTarget.address}` })
                : contextPort
                  ? this._t("neardap.configTitleTarget", { target: contextPort })
                  : this._t("neardap.configTitle");
        const placeHolder = activeSummary
            ? this._t("neardap.configPlaceholderActive", { summary: activeSummary })
            : this._t("neardap.configPlaceholder");

        const items = [
            ...this._separator(this._t("neardap.sectionMode")),
            {
                label: `$(radio-tower) ${this._t("neardap.modeSleTitle")}`,
                description:
                    state.active && !state.isWifi && state.mode === "sle"
                        ? this._t("neardap.activeBadge", { target: this._formatPortDisplay(state.port) })
                        : hintedPort
                          ? this._t("neardap.modeSleDescPort", { port: hintedPort })
                          : this._t("neardap.modeSleDesc"),
                detail: this._t("neardap.modeSleDetail"),
                kind: "sle",
                value: "sle",
                picked: state.active && !state.isWifi && state.mode === "sle"
            },
            {
                label: `$(plug) ${this._t("neardap.modeWiredTitle")}`,
                description:
                    state.active && !state.isWifi && state.mode === "wired"
                        ? this._t("neardap.activeBadge", { target: this._formatPortDisplay(state.port) })
                        : hintedPort
                          ? this._t("neardap.modeWiredDescPort", { port: hintedPort })
                          : this._t("neardap.modeWiredDesc"),
                detail: this._t("neardap.modeWiredDetail"),
                kind: "wired",
                value: "wired",
                picked: state.active && !state.isWifi && state.mode === "wired"
            },
            {
                label: `$(wifi) ${this._t("neardap.modeWifiTitle")}`,
                description: state.isWifi
                    ? this._t("neardap.activeBadge", { target: state.wifiTarget.address })
                    : state.wifiTarget
                      ? this._t("neardap.modeWifiDescSaved", { address: state.wifiTarget.address })
                      : this._t("neardap.modeWifiDesc"),
                detail: this._t("neardap.modeWifiDetail"),
                kind: "wifi",
                value: "wifi",
                picked: state.isWifi
            },
            ...this._separator(this._t("neardap.sectionTools")),
            {
                label: `$(link) ${this._t("neardap.pairManageItem")}`,
                description: pinnedMac
                    ? this._t("neardap.pairManageDescPinned", { mac: pinnedMac })
                    : this._t("neardap.pairManageDesc"),
                kind: "pair",
                value: "pair"
            },
            {
                label: `$(lightbulb) ${this._t("neardap.identifyItem")}`,
                description: this._t("neardap.identifyDesc"),
                kind: "identify",
                value: "identify"
            },
            {
                label: `$(sync) ${this._t("neardap.rebootItem")}`,
                description: this._t("neardap.rebootDesc"),
                kind: "reboot",
                value: "reboot"
            },
            {
                label: `$(debug-disconnect) ${this._t("neardap.wifiStopItem")}`,
                description: this._t("neardap.wifiStopDesc"),
                kind: "stopWifi",
                value: "stopWifi"
            }
        ];

        const picked = await this.vscode.window.showQuickPick(items, { title, placeHolder });
        if (!picked) return null;
        if (picked.kind === "sle" || picked.kind === "wired") {
            return this._configureSerialMode(picked.kind, { boards, contextPort, state });
        }
        if (picked.kind === "wifi") {
            return this._configureWifiMode({ contextPort, state });
        }
        if (picked.kind === "pair") {
            return this.managePairing({ preferredPort: contextPort });
        }
        if (picked.kind === "identify") {
            return this.identifyBoard({ preferredPort: contextPort });
        }
        if (picked.kind === "reboot") {
            return this.rebootBoard({ preferredPort: contextPort });
        }
        if (picked.kind === "stopWifi") {
            return this.stopWifi({ preferredPort: contextPort });
        }
        return null;
    }

    async _pickSerialBoard(placeHolder, options = {}) {
        const config = this._config();
        const currentPort = normalizeSerialPortName(config.get("nearDap.port", ""));
        const preferredPort = normalizeSerialPortName(options.preferredPort || "");
        const boards = await this._listSerialBoards();

        if (preferredPort) {
            const matched = boards.find((board) => canonicalPortKey(board.port) === canonicalPortKey(preferredPort));
            if (matched) return { port: matched.port, boards };
        }

        if (
            boards.length === 1 &&
            (!currentPort ||
                currentPort.toLowerCase() === "auto" ||
                canonicalPortKey(currentPort) === canonicalPortKey(boards[0].port))
        ) {
            return { port: boards[0].port, boards };
        }

        if (boards.length >= 1) {
            const items = [
                ...boards.map((device) => ({
                    label: device.port,
                    description: this._linkStatusText(device, "sle"),
                    detail: [
                        device.localMac ? this._t("neardap.cardTooltipMac", { mac: device.localMac }) : "",
                        device.pinnedMac ? this._t("neardap.cardTooltipPinned", { mac: device.pinnedMac }) : ""
                    ]
                        .filter(Boolean)
                        .join(" · "),
                    value: device.port,
                    picked: canonicalPortKey(device.port) === canonicalPortKey(currentPort)
                })),
                {
                    label: this._t("neardap.manualPort"),
                    description: this._t("neardap.manualPortDesc"),
                    value: "__manual__"
                }
            ];
            const picked = await this.vscode.window.showQuickPick(items, { placeHolder });
            if (!picked) return null;
            if (picked.value !== "__manual__") return { port: picked.value, boards };
        }

        if (typeof this.vscode.window?.showInputBox !== "function") {
            const fallback = currentPort && currentPort.toLowerCase() !== "auto" ? currentPort : boards[0]?.port || "";
            return fallback ? { port: fallback, boards } : null;
        }
        const entered = await this.vscode.window.showInputBox({
            prompt: this._t(boards.length ? "neardap.enterPortPrompt" : "neardap.enterPortEmptyHint"),
            placeHolder: process.platform === "win32" ? "COM17" : "/dev/ttyUSB0",
            value: currentPort && currentPort.toLowerCase() !== "auto" ? currentPort : ""
        });
        if (entered === undefined) return null;
        const clean = normalizeSerialPortName(entered);
        if (!clean || clean.toLowerCase() === "auto") return null;
        return { port: clean, boards };
    }

    async _pickWifiPersistOption() {
        const picked = await this.vscode.window.showQuickPick(
            [
                {
                    label: this._t("neardap.wifiSaveNo"),
                    description: this._t("neardap.wifiSaveNoDesc"),
                    persist: false
                },
                {
                    label: this._t("neardap.wifiSaveYes"),
                    description: this._t("neardap.wifiSaveYesDesc"),
                    persist: true
                }
            ],
            { placeHolder: this._t("neardap.wifiSavePrompt") }
        );
        return picked ? picked.persist : null;
    }

    /**
     * Discovers READY Near-DAP Wi-Fi probes on the local LAN via UDP 4441 and connects to the selected one.
     */
    async discoverWifiBoards() {
        this.host._assertConnectionEditable({ "nearDap.wifiHost": true });
        const probes = await this._withProgress(this._t("neardap.wifiDiscovering"), () =>
            this.control.discoverNearDapWifiProbes({ timeoutMs: 800 })
        );
        if (!Array.isArray(probes) || !probes.length) {
            this.vscode.window?.showWarningMessage?.(this._t("neardap.wifiDiscoverEmpty"));
            return false;
        }
        for (const probe of probes) this._recordWifiTelemetry?.(probe);
        const picked = await this.vscode.window.showQuickPick(
            probes.map((probe) => {
                const rssiLabel = this._t(`neardap.rssi.${classifyRssiLevel(probe.rssi)}`);
                const rssiText = probe.rssi !== null ? `${rssiLabel} (${probe.rssi} dBm)` : rssiLabel;
                const desc = [
                    rssiText,
                    probe.channel ? `CH ${probe.channel}` : "",
                    probe.busy ? this._t("neardap.wifiBusyTag") : ""
                ]
                    .filter(Boolean)
                    .join(" · ");
                return {
                    label: probe.address || probe.endpoint,
                    description: desc,
                    detail: this._t("neardap.cardTooltipMac", { mac: probe.mac }),
                    probe
                };
            }),
            { placeHolder: this._t("neardap.wifiDiscoverPick") }
        );
        if (!picked?.probe) return null;
        this._recordWifiTelemetry?.(picked.probe);
        return this._applyWifiSelection(picked.probe.endpoint);
    }

    /**
     * Flashes the LED on a serial-connected Near-DAP board to physically locate it.
     * @param {{ preferredPort?: string, durationMs?: number }} [options]
     */
    async identifyBoard(options = {}) {
        this.host._assertConnectionEditable({ "nearDap.mode": true });
        const pickedBoard = await this._pickSerialBoard(this._t("neardap.identifyPickBoard"), options);
        if (!pickedBoard) return null;
        const { port, boards } = pickedBoard;
        const expectedLocalMac = boards.find(
            (board) => canonicalPortKey(board.port) === canonicalPortKey(port)
        )?.localMac;
        const durationMs = options.durationMs ?? 3000;
        await this._withProbe(async () => {
            const highBaudrate = Number(this._config().get("nearDap.baudrate", 2000000)) || 2000000;
            await this.control.identifyNearDapBoard(port, { durationMs, highBaudrate, expectedLocalMac });
        });
        this.vscode.window?.showInformationMessage?.(this._t("neardap.identifyDone", { port }));
        return true;
    }

    /**
     * Cleanly reboots a serial-connected Near-DAP board and refreshes connected probe inventory.
     * @param {{ preferredPort?: string }} [options]
     */
    async rebootBoard(options = {}) {
        this.host._assertConnectionEditable({ "nearDap.mode": true });
        const pickedBoard = await this._pickSerialBoard(this._t("neardap.rebootPickBoard"), options);
        if (!pickedBoard) return null;
        const { port, boards } = pickedBoard;
        const expectedLocalMac = boards.find(
            (board) => canonicalPortKey(board.port) === canonicalPortKey(port)
        )?.localMac;
        await this._withProbe(async () => {
            const highBaudrate = Number(this._config().get("nearDap.baudrate", 2000000)) || 2000000;
            await this.control.rebootNearDapBoard(port, { highBaudrate, expectedLocalMac });
            resetNearDapDiscoveryCache();
            this._clearCache?.();
        });
        await this._refreshConfiguration();
        this.vscode.window?.showInformationMessage?.(this._t("neardap.rebootDone", { port }));
        return true;
    }

    async _pickPersistOption() {
        const picked = await this.vscode.window.showQuickPick(
            [
                {
                    label: this._t("neardap.pairSaveYes"),
                    description: this._t("neardap.pairSaveYesDesc"),
                    persist: true
                },
                {
                    label: this._t("neardap.pairSaveNo"),
                    description: this._t("neardap.pairSaveNoDesc"),
                    persist: false
                }
            ],
            { placeHolder: this._t("neardap.pairSavePrompt") }
        );
        return picked ? picked.persist : null;
    }

    async _applyPairingPin(port, board, boards, targetMac, persist) {
        const localTargetBoard = boards.find(
            (item) =>
                item.port &&
                canonicalPortKey(item.port) !== canonicalPortKey(port) &&
                item.localMac &&
                item.localMac.toUpperCase() === targetMac.toUpperCase()
        );
        let mutualPort = "";
        if (localTargetBoard && board.localMac) {
            const mutualChoice = await this.vscode.window.showQuickPick(
                [
                    { label: this._t("neardap.pairMutualYes"), apply: true },
                    { label: this._t("neardap.pairMutualNo"), apply: false }
                ],
                {
                    placeHolder: this._t("neardap.pairMutualPrompt", {
                        targetPort: localTargetBoard.port,
                        hostMac: board.localMac
                    })
                }
            );
            if (!mutualChoice) return null;
            if (mutualChoice.apply) mutualPort = localTargetBoard.port;
        }

        await this._withProbe(async () => {
            const config = this._config();
            const highBaudrate = Number(config.get("nearDap.baudrate", 2000000)) || 2000000;
            await this.control.configureNearDapPeer(port, targetMac, {
                persist,
                highBaudrate,
                expectedLocalMac: board.localMac
            });
            // The wizard pairs this board. Its MAC filter remains on the board when the workspace later selects
            // another serial port, and volatile pairing expires when the board loses power.
            const targetScope = this._workspaceTarget();
            await this._ensureNearDapBackendSelected(config, targetScope);
            await config.update("nearDap.peer", "", targetScope);
            await config.update("nearDap.peerSave", false, targetScope);
            await config.update("nearDap.port", port, targetScope);
            await config.update("nearDap.mode", "sle", targetScope);
            if (mutualPort) {
                await this.control.configureNearDapPeer(mutualPort, board.localMac, {
                    persist,
                    highBaudrate,
                    expectedLocalMac: targetMac
                });
            }
        });
        await this._refreshConfiguration();

        const message = mutualPort
            ? this._t("neardap.pairMutualDone", { hostPort: port, targetPort: mutualPort, peer: targetMac })
            : this._t("neardap.pairPinnedDone", { port, peer: targetMac });
        this.vscode.window?.showInformationMessage?.(message);
        return true;
    }

    /**
     * Interactive SLE explicit pairing workflow (scan targets, manual pin, clear pin, unpair).
     * @param {{ preferredPort?: string }} [options]
     */
    async managePairing(options = {}) {
        this.host._assertConnectionEditable({ "nearDap.peer": true });
        const pickedBoard = await this._pickSerialBoard(this._t("neardap.pairPickBoard"), options);
        if (!pickedBoard) return null;

        const { port, boards } = pickedBoard;
        const config = this._config();
        const highBaudrate = Number(config.get("nearDap.baudrate", 2000000)) || 2000000;
        const board = await this._withProbe(() => this.control.readNearDapBoardInfo(port, { highBaudrate }));
        const pinSummary = board.peerPinned
            ? this._t("neardap.pairStatusPinned", { mac: board.pinnedMac || board.peerMac || "MAC" })
            : this._t("neardap.pairStatusAny");

        const action = await this.vscode.window.showQuickPick(
            [
                {
                    label: this._t("neardap.pairScanAction"),
                    description: this._t("neardap.pairScanDesc"),
                    value: "scan"
                },
                {
                    label: this._t("neardap.pairManualAction"),
                    description: this._t("neardap.pairManualDesc"),
                    value: "manual"
                },
                {
                    label: this._t("neardap.pairClearAction"),
                    description: this._t("neardap.pairClearDesc"),
                    value: "clear"
                },
                {
                    label: this._t("neardap.pairUnpairAction"),
                    description: this._t("neardap.pairUnpairDesc"),
                    value: "unpair"
                }
            ],
            {
                placeHolder: this._t("neardap.pairPickAction", { port, status: pinSummary })
            }
        );
        if (!action) return null;

        if (action.value === "scan") {
            const scanResult = await this._withProgress(this._t("neardap.pairScanning", { port }), () =>
                this._withProbe(() => this.control.scanNearDapTargets(port, { highBaudrate }))
            );
            const targets = scanResult?.targets || [];
            if (!targets.length) {
                this.vscode.window?.showWarningMessage?.(this._t("neardap.pairNoTargets"));
                return false;
            }
            const targetItem = await this.vscode.window.showQuickPick(
                targets.map((target) => {
                    const pinLabel = !target.pinnedTo
                        ? this._t("neardap.pairTargetFree")
                        : target.pinnedTo === board.localMac
                          ? this._t("neardap.pairTargetPinnedSelf")
                          : this._t("neardap.pairTargetPinnedOther", { host: target.pinnedTo });
                    return {
                        label: target.mac,
                        description: `${target.rssi} dBm · ${pinLabel}`,
                        mac: target.mac
                    };
                }),
                {
                    placeHolder: this._t("neardap.pairPickTarget", { mac: board.localMac || port })
                }
            );
            if (!targetItem) return null;
            const persist = await this._pickPersistOption();
            if (persist === null) return null;
            return this._applyPairingPin(port, board, boards, targetItem.mac, persist);
        }

        if (action.value === "manual") {
            const entered = await this.vscode.window.showInputBox({
                prompt: this._t("neardap.pairEnterMacPrompt"),
                placeHolder: "E2826BF1714E",
                value: board.pinnedMac || "",
                validateInput: (val) => {
                    try {
                        const normalized = normalizeNearDapPeer(val);
                        if (!normalized || normalized === "ANY") return this._t("err.NEARDAP_PEER_INVALID");
                        if (board.localMac && normalized === board.localMac) return this._t("err.NEARDAP_PEER_INVALID");
                        return null;
                    } catch {
                        return this._t("err.NEARDAP_PEER_INVALID");
                    }
                }
            });
            if (entered === undefined) return null;
            const targetMac = normalizeNearDapPeer(entered);
            if (!targetMac || targetMac === "ANY") return null;
            const persist = await this._pickPersistOption();
            if (persist === null) return null;
            return this._applyPairingPin(port, board, boards, targetMac, persist);
        }

        if (action.value === "clear") {
            await this._withProbe(async () => {
                await this.control.configureNearDapPeer(port, "ANY", {
                    persist: true,
                    highBaudrate,
                    expectedLocalMac: board.localMac
                });
                if (canonicalPortKey(config.get("nearDap.port", "")) === canonicalPortKey(port)) {
                    const targetScope = this._workspaceTarget();
                    await config.update("nearDap.peer", "", targetScope);
                    await config.update("nearDap.peerSave", false, targetScope);
                }
            });
            await this._refreshConfiguration();
            this.vscode.window?.showInformationMessage?.(this._t("neardap.pairClearedDone", { port }));
            return true;
        }

        if (action.value === "unpair") {
            await this._withProbe(() =>
                this.control.unpairNearDapBoard(port, { highBaudrate, expectedLocalMac: board.localMac })
            );
            await this._refreshConfiguration();
            this.vscode.window?.showInformationMessage?.(this._t("neardap.pairUnpairedDone", { port }));
            return true;
        }
        return null;
    }

    /**
     * One-click serial Wi-Fi provisioning wizard (AT+E5WIFI) that automatically activates Wi-Fi mode on READY.
     * @param {{ preferredPort?: string }} [options]
     */
    async configureWifi(options = {}) {
        this.host._assertConnectionEditable({ "nearDap.wifiHost": true });
        const pickedBoard = await this._pickSerialBoard(this._t("neardap.wifiPickBoard"), options);
        if (!pickedBoard) return null;
        const { port, boards } = pickedBoard;
        const expectedLocalMac = boards.find(
            (board) => canonicalPortKey(board.port) === canonicalPortKey(port)
        )?.localMac;

        const lanIps = this.control.detectLocalLanIpv4s() || [];
        let clientIpv4 = "";
        if (lanIps.length) {
            const ipChoice = await this.vscode.window.showQuickPick(
                [
                    ...lanIps.map((item) => ({
                        label: item.address,
                        description: item.interfaceName,
                        value: item.address
                    })),
                    {
                        label: this._t("neardap.wifiManualClientIp"),
                        value: "__manual__"
                    }
                ],
                { placeHolder: this._t("neardap.wifiPickClientIp") }
            );
            if (!ipChoice) return null;
            if (ipChoice.value !== "__manual__") clientIpv4 = ipChoice.value;
        }
        if (!clientIpv4) {
            const enteredIp = await this.vscode.window.showInputBox({
                prompt: this._t("neardap.wifiEnterClientIp"),
                placeHolder: "192.168.1.100",
                validateInput: (val) => {
                    try {
                        validateWifiProvisionParams({ ssid: "check", password: "password123", clientIpv4: val });
                        return null;
                    } catch {
                        return this._t("err.NEARDAP_WIFI_PARAM_INVALID");
                    }
                }
            });
            if (enteredIp === undefined) return null;
            clientIpv4 = String(enteredIp).trim();
        }

        const ssid = await this.vscode.window.showInputBox({
            prompt: this._t("neardap.wifiEnterSsid"),
            placeHolder: "MyLab-2.4G",
            validateInput: (val) => {
                try {
                    validateWifiProvisionParams({ ssid: val, password: "password123", clientIpv4 });
                    return null;
                } catch {
                    return this._t("err.NEARDAP_WIFI_PARAM_INVALID");
                }
            }
        });
        if (ssid === undefined) return null;

        const password = await this.vscode.window.showInputBox({
            prompt: this._t("neardap.wifiEnterPassword"),
            password: true,
            validateInput: (val) => {
                try {
                    validateWifiProvisionParams({ ssid, password: val, clientIpv4 });
                    return null;
                } catch {
                    return this._t("err.NEARDAP_WIFI_PARAM_INVALID");
                }
            }
        });
        if (password === undefined) return null;

        const persist = await this._pickWifiPersistOption();
        if (persist === null) return null;

        const provisioned = await this._withProgress(
            this._t("neardap.wifiProvisioning", { port }),
            async (progress, token) => {
                const abort = new AbortController();
                if (token.isCancellationRequested) abort.abort();
                const subscription = token.onCancellationRequested(() => abort.abort());
                try {
                    return await this._withProbe(async () => {
                        const config = this._config();
                        const highBaudrate = Number(config.get("nearDap.baudrate", 2000000)) || 2000000;
                        const result = await this.control.configureNearDapWifi(
                            port,
                            { ssid, password, clientIpv4, persist },
                            {
                                highBaudrate,
                                expectedLocalMac,
                                signal: abort.signal,
                                onProgress: ({ state, ipv4, info }) =>
                                    progress.report({ message: this._formatWifiProgress(state, ipv4, info) })
                            }
                        );
                        const targetScope = this._workspaceTarget();
                        await this._ensureNearDapBackendSelected(config, targetScope);
                        await config.update("nearDap.wifiHost", result.host, targetScope);
                        await config.update("nearDap.mode", "wifi", targetScope);
                        return result;
                    });
                } finally {
                    subscription?.dispose();
                }
            },
            true
        );
        if (provisioned?.host) {
            this._recordWifiTelemetry?.({
                endpoint: provisioned.host,
                mac: provisioned.localMac,
                rssi: provisioned.rssi,
                channel: provisioned.channel
            });
        }
        await this._refreshConfiguration();
        this.vscode.window?.showInformationMessage?.(this._t("neardap.wifiReadyDone", { endpoint: provisioned.host }));
        return true;
    }

    /**
     * Stops Near-DAP Wi-Fi mode on a serial-attached board (AT+E5WIFI) and restores SLE mode in settings.
     * @param {{ preferredPort?: string }} [options]
     */
    async stopWifi(options = {}) {
        this.host._assertConnectionEditable({ "nearDap.wifiHost": true });
        const pickedBoard = await this._pickSerialBoard(this._t("neardap.wifiStopPickBoard"), options);
        if (!pickedBoard) return null;
        const { port, boards } = pickedBoard;
        const expectedLocalMac = boards.find(
            (board) => canonicalPortKey(board.port) === canonicalPortKey(port)
        )?.localMac;

        await this._withProbe(async () => {
            const config = this._config();
            const highBaudrate = Number(config.get("nearDap.baudrate", 2000000)) || 2000000;
            await this.control.stopNearDapWifi(port, { highBaudrate, expectedLocalMac });
            if (config.get("nearDap.mode", "sle") === "wifi") {
                const targetScope = this._workspaceTarget();
                await config.update("nearDap.mode", "sle", targetScope);
                if (!normalizeSerialPortName(config.get("nearDap.port", ""))) {
                    await config.update("nearDap.port", port, targetScope);
                }
            }
        });
        await this._refreshConfiguration();
        this.vscode.window?.showInformationMessage?.(this._t("neardap.wifiStoppedDone", { port }));
        return true;
    }
}

module.exports = { NearDapActions };
