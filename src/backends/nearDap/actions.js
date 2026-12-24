"use strict";

const { normalizeSerialPortName } = require("../../hardware/serialTransport");
const {
    canonicalPortKey,
    discoverNearDapProbes,
    discoverNearDapWifiProbes,
    portFromNearDapDeviceId,
    recordNearDapPortCache,
    resetNearDapDiscoveryCache,
    scanWifiNetworks
} = require("../../nearDapDiscovery");
const { classifyRssiLevel, normalizeNearDapPeer, parseNearDapWifiHost } = require("../../nearDapProtocol");
const {
    configureNearDapPeer,
    configureNearDapWifi,
    identifyNearDapBoard,
    readNearDapBoardInfo,
    rebootNearDapBoard,
    scanNearDapTargets,
    selectNearDapMode,
    unpairNearDapBoard,
    validateWifiProvisionParams
} = require("../../nearDapControl");
const { boardMac } = require("./deviceRegistry");
const { CACHE_KEYS } = require("../../cacheKeys");
const { configuredBackend, readExplicitSetting } = require("../../services/hardwareBackend");

/**
 * Interactive VS Code command flows for Near-DAP 4-mode switching (IDLE / WIRED / SLE / WIFI),
 * symmetric SLE peer binding, and Open/WPA Wi-Fi provisioning.
 */
class NearDapActions {
    /**
     * @param {any} host
     * @param {{
     *   vscode: any,
     *   scanSerialBoards?: Function,
     *   discoverWifiProbes?: Function,
     *   recordBoard?: Function,
     *   recordWifiTelemetry?: Function,
     *   forgetWifi?: Function,
     *   clearCache?: Function,
     *   control?: Record<string, any>
     * }} options
     */
    constructor(
        host,
        {
            vscode,
            scanSerialBoards,
            discoverWifiProbes,
            recordBoard,
            recordWifiTelemetry,
            forgetWifi,
            clearCache,
            control = {}
        }
    ) {
        this.host = host;
        this.vscode = vscode;
        this._scanSerialBoards = scanSerialBoards || null;
        this._discoverWifiProbes = discoverWifiProbes || null;
        this._recordBoard = recordBoard;
        this._recordWifiTelemetry = recordWifiTelemetry || null;
        this._forgetWifi = forgetWifi;
        this._clearCache = clearCache || null;
        this.control = {
            scanWifiNetworks: control.scanWifiNetworks || scanWifiNetworks,
            discoverNearDapWifiProbes: control.discoverNearDapWifiProbes || discoverNearDapWifiProbes,
            readNearDapBoardInfo: control.readNearDapBoardInfo || readNearDapBoardInfo,
            scanNearDapTargets: control.scanNearDapTargets || scanNearDapTargets,
            selectNearDapMode: control.selectNearDapMode || selectNearDapMode,
            configureNearDapPeer: control.configureNearDapPeer || configureNearDapPeer,
            unpairNearDapBoard: control.unpairNearDapBoard || unpairNearDapBoard,
            configureNearDapWifi: control.configureNearDapWifi || configureNearDapWifi,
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

    _workspaceState() {
        return this.host?._context?.workspaceState || null;
    }

    _highBaudrate() {
        return Number(this._config().get("nearDap.baudrate", 2000000)) || 2000000;
    }

    changedError() {
        return Object.assign(new Error(this._t("neardap.boardChanged")), {
            code: "NEARDAP_BOARD_CHANGED",
            i18nKey: "neardap.boardChanged"
        });
    }

    assertSelection(mode, port, endpoint, mac) {
        const config = this._config();
        const wanted = {
            backend: "near-dap",
            "nearDap.mode": mode,
            ...(mode === "wifi" ? { "nearDap.wifiHost": endpoint } : { "nearDap.port": port })
        };
        for (const [key, value] of Object.entries(wanted)) {
            const fixed = readExplicitSetting(config, key);
            if (fixed === undefined) continue;
            if (key === "nearDap.port" && canonicalPortKey(fixed) === canonicalPortKey(value)) continue;
            if (key === "nearDap.wifiHost" && parseNearDapWifiHost(fixed)?.canonical === endpoint) continue;
            if (fixed !== value) this.settingConflict(key);
        }
        if (mode === "sle" && mac && boardMac(readExplicitSetting(config, "nearDap.peer")) === mac) {
            this.settingConflict("nearDap.peer");
        }
    }

    assertPeerSelection(peer) {
        const fixed = normalizeNearDapPeer(readExplicitSetting(this._config(), "nearDap.peer"));
        if (fixed && fixed !== normalizeNearDapPeer(peer)) this.settingConflict("nearDap.peer");
    }

    settingConflict(key) {
        const params = { key: "emberprobe." + key };
        throw Object.assign(new Error(this._t("neardap.settingConflict", params)), {
            code: "PROBE_CONFIGURATION_CHANGED",
            i18nKey: "neardap.settingConflict",
            i18nParams: params
        });
    }

    _observeBoard(info) {
        if (info?.port) recordNearDapPortCache(info.port, info);
        this._recordBoard?.(info);
    }

    /**
     * Pure EmberProbe workspace route selection: NEVER opens serial ports or mutates board mode.
     * @param {{ mode: string, mac?: string, board?: any, wifi?: any }} route
     */
    async selectWorkspaceRoute(route) {
        const mode = route.mode;
        if (!["wired", "sle", "wifi"].includes(mode)) throw this.changedError();
        const port = route.board?.port || "";
        const endpoint = route.wifi?.endpoint || "";
        const mac = boardMac(route.mac);
        this.assertSelection(mode, port, endpoint, mac);
        await this._ensureNearDapBackendSelected(this._config());
        await this._updateSelection(
            mode === "wifi" ? { mode, wifiHost: endpoint, wifiMac: mac } : { mode, port, serialMac: mac }
        );
    }

    async _updateSelection(patch) {
        const state = this._workspaceState();
        if (!state || typeof state.update !== "function") return;
        const prev = state.get?.(CACHE_KEYS.nearDapSelection) || {};
        this.host._probeCoordinator?.releaseIdle?.();
        await this.host._probeCoordinator?.waitForIdleRelease?.();
        const next = { ...prev, ...patch };
        delete next.serialModes;
        if (
            patch.port &&
            (canonicalPortKey(prev.port || "") !== canonicalPortKey(patch.port) || prev.serialMac !== patch.serialMac)
        ) {
            if (!Object.hasOwn(patch, "peer")) {
                delete next.peer;
                delete next.peerSave;
            }
            if (!patch.serialMac) delete next.serialMac;
        }
        if (!next.wifiMac) delete next.wifiMac;
        if (!next.serialMac) delete next.serialMac;
        await state.update(CACHE_KEYS.nearDapSelection, next);
    }

    _readSetting(config, saved, key, field, fallback) {
        const explicit = readExplicitSetting(config, key);
        if (explicit !== undefined) return explicit;
        if (saved && Object.prototype.hasOwnProperty.call(saved, field) && saved[field] !== undefined) {
            return saved[field];
        }
        return config.get(key, fallback);
    }

    _separator(label) {
        const kind = this.vscode.QuickPickItemKind?.Separator;
        return kind === undefined ? [] : [{ label, kind }];
    }

    _readState(config = this._config()) {
        const saved = this._workspaceState()?.get?.(CACHE_KEYS.nearDapSelection) || null;
        const rawMode = String(this._readSetting(config, saved, "nearDap.mode", "mode", "sle") || "sle")
            .trim()
            .toLowerCase();
        const mode = rawMode === "wired" ? "wired" : rawMode === "wifi" ? "wifi" : "sle";
        const port = normalizeSerialPortName(this._readSetting(config, saved, "nearDap.port", "port", ""));
        const wifiRaw = String(this._readSetting(config, saved, "nearDap.wifiHost", "wifiHost", "") || "").trim();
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

    _boardStatusText(device) {
        const mode = String(device?.boardMode || "IDLE").toLowerCase();
        if (mode === "sle") {
            const state = String(device?.linkState || "").toUpperCase();
            if (state === "READY" && boardMac(device?.peerMac)) {
                return `${this._t("neardap.modeShort.sle")} · ${this._t("neardap.link.ready")}`;
            }
            if (state === "CONNECTING" || state === "CONN") {
                return `${this._t("neardap.modeShort.sle")} · ${this._t("neardap.link.connecting")}`;
            }
            return `${this._t("neardap.modeShort.sle")} · ${this._t("neardap.link.searching")}`;
        }
        if (mode === "wifi") {
            return device?.wifiIp
                ? `${this._t("neardap.modeShort.wifi")} · ${device.wifiIp}`
                : this._t("neardap.modeShort.wifi");
        }
        if (mode === "wired") return this._t("neardap.modeShort.wired");
        return this._t("neardap.modeShort.idle");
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
            await this.host._probeCoordinator.waitForIdleRelease?.();
            return await task();
        } finally {
            lease.release();
        }
    }

    async _ensureNearDapBackendSelected(config) {
        const state = this._workspaceState();
        if (configuredBackend(config, this.host._backendRegistry, state) !== "near-dap") {
            await state?.update?.(CACHE_KEYS.backend, "near-dap");
            this.host._backendRouter?.observeConfiguration?.();
        }
    }

    async refreshSelection() {
        this.host.connectionConfigurationChanged?.();
        await this.host._connectedProbes?.refresh?.();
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
        const found =
            (await discoverNearDapProbes({ force: true, highBaudrate: this._highBaudrate() }).catch(() => [])) || [];
        return found.filter((device) => device?.port && device.transportKind !== "tcp");
    }

    async _switchSerialBoardMode(mode, board) {
        const upper = mode.toUpperCase();
        const expectedLocalMac = boardMac(board.localMac);
        if (!expectedLocalMac) throw this.changedError();
        if (mode !== "idle") this.assertSelection(mode, board.port, "", expectedLocalMac);
        let info = null;
        await this._withProbe(async () => {
            info = await this.control.selectNearDapMode(board.port, upper, {
                expectedLocalMac,
                highBaudrate: this._highBaudrate(),
                waitForReady: upper === "SLE"
            });
            this._observeBoard(info);
        });
        if (mode !== "idle") {
            await this._ensureNearDapBackendSelected(this._config());
            await this._updateSelection({ mode, port: board.port, serialMac: expectedLocalMac });
        }
        await this.refreshSelection();
        return true;
    }

    async _applyWifiSelection(canonicalHost, mac = "") {
        this.host._assertConnectionEditable({ "nearDap.wifiHost": canonicalHost, "nearDap.mode": "wifi" });
        this.assertSelection("wifi", "", canonicalHost, mac);
        await this._ensureNearDapBackendSelected(this._config());
        await this._updateSelection({ mode: "wifi", wifiHost: canonicalHost, wifiMac: mac });
        await this.refreshSelection();
        return true;
    }

    _observeWifiProgress(board, status) {
        if (!board?.port) return;
        const wifiEndpoint = status.host || (status.state === "READY" ? `${status.ipv4}:${status.port}` : "");
        this._observeBoard({
            ...board,
            boardMode: "WIFI",
            linkState: "OFF",
            peerMac: "",
            sleRssi: null,
            wifiState: wifiEndpoint ? "READY" : status.state,
            wifiIp: status.ipv4 && status.ipv4 !== "0.0.0.0" ? status.ipv4 : "",
            wifiEndpoint,
            wifiSaved: true,
            wifiSsid: status.wifiSsid ?? board.wifiSsid ?? "",
            wifiRssi: status.rssi ?? status.info?.rssi ?? null
        });
    }

    async _resumeWifi(board) {
        const expectedLocalMac = boardMac(board.localMac);
        if (!expectedLocalMac) throw this.changedError();
        const result = await this._withProgress(this._t("neardap.wifiProvisioning", { port: board.port }), (progress) =>
            this._withProbe(() =>
                this.control.selectNearDapMode(board.port, "WIFI", {
                    expectedLocalMac,
                    onProgress: (status) => {
                        if (status.state !== "READY") this._observeWifiProgress(board, status);
                        progress.report({
                            message: this._formatWifiProgress(status.state, status.ipv4, status.info)
                        });
                    },
                    highBaudrate: this._highBaudrate()
                })
            )
        ).catch(async (error) => {
            await this.host._connectedProbes?.refresh?.();
            throw error;
        });
        this._observeWifiProgress(board, result);
        return this._applyWifiSelection(result.host, expectedLocalMac);
    }

    async _pickConnectionSerialPort(mode, boards, currentPort) {
        const items = [
            ...(boards.length
                ? [
                      ...this._separator(this._t("neardap.sectionDetectedBoards")),
                      ...boards.map((device) => {
                          const isCurrent = canonicalPortKey(device.port) === canonicalPortKey(currentPort);
                          const desc = [
                              this._boardStatusText(device),
                              isCurrent ? this._t("neardap.currentPortBadge") : ""
                          ]
                              .filter(Boolean)
                              .join(" · ");
                          const detail = [
                              device.localMac ? this._t("neardap.cardTooltipMac", { mac: device.localMac }) : "",
                              device.pinnedMac ? this._t("neardap.cardTooltipPinned", { mac: device.pinnedMac }) : ""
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
        let chosenPort = contextPort || "";
        if (!chosenPort && boards.length === 1) {
            chosenPort = boards[0].port;
        } else if (!chosenPort) {
            chosenPort = await this._pickConnectionSerialPort(mode, boards, state.isWifi ? "" : state.port);
            if (!chosenPort) return null;
        }
        const auto = chosenPort.toLowerCase() === "auto";
        const board = auto
            ? boards.length === 1
                ? boards[0]
                : null
            : boards.find((b) => canonicalPortKey(b.port) === canonicalPortKey(chosenPort));
        if (board && boardMac(board.localMac)) {
            return this._switchSerialBoardMode(mode, board);
        }
        if (mode === "idle") return null;
        this.assertSelection(mode, chosenPort, "", "");
        await this._ensureNearDapBackendSelected(this._config());
        await this._updateSelection({ mode, port: chosenPort, serialMac: "" });
        await this.refreshSelection();
        return true;
    }

    async _configureWifiMode({ contextPort, state, scope, scoped, board }) {
        // One-click path when configuring Wi-Fi on a specific USB board:
        if (scoped && board) {
            if (board.boardMode === "WIFI" && board.wifiState === "READY" && board.wifiEndpoint) {
                return this._applyWifiSelection(board.wifiEndpoint, boardMac(board.localMac));
            }
            if (board.wifiSaved) {
                return this._resumeWifi(board);
            }
            return this.configureWifi(scope);
        }

        const items = [
            ...(board?.wifiSaved && board.wifiState !== "READY"
                ? [
                      {
                          label: `$(broadcast) ${this._t("neardap.resumeWifi")}`,
                          description: board.port,
                          kind: "resumeWifi"
                      }
                  ]
                : []),
            ...(state.wifiTarget && !state.isWifi
                ? [
                      {
                          label: `$(check) ${this._t("neardap.wifiUseSaved")}`,
                          description: this._t("neardap.wifiUseSavedDesc", { address: state.wifiTarget.address }),
                          kind: "savedWifi",
                          host: state.wifiTarget.canonical
                      }
                  ]
                : []),
            {
                label: `$(search) ${this._t("neardap.wifiDiscoverItem")}`,
                description: this._t("neardap.wifiDiscoverDesc"),
                kind: "discoverWifi"
            },
            {
                label: `$(broadcast) ${this._t("neardap.wifiProvisionItem")}`,
                description: this._t("neardap.wifiProvisionDesc"),
                kind: "provisionWifi"
            },
            {
                label: `$(globe) ${this._t("neardap.wifiManualItem")}`,
                description: state.wifiTarget
                    ? this._t("neardap.wifiManualDescCurrent", { address: state.wifiTarget.address })
                    : this._t("neardap.wifiManualDesc"),
                kind: "manualWifi"
            }
        ];
        const choices = scoped && !contextPort ? items.filter((item) => item.kind !== "provisionWifi") : items;
        const picked = await this.vscode.window.showQuickPick(choices, {
            title: this._t("neardap.wifiMenuTitle"),
            placeHolder: this._t("neardap.wifiMenuPlaceholder")
        });
        if (!picked) return null;
        if (picked.kind === "resumeWifi") return this._resumeWifi(board);
        if (picked.kind === "savedWifi") {
            return this._applyWifiSelection(
                picked.host,
                scope.expectedMac || boardMac(this._workspaceState()?.get?.(CACHE_KEYS.nearDapSelection)?.wifiMac)
            );
        }
        if (picked.kind === "discoverWifi") return this.discoverWifiBoards();
        if (scoped && !contextPort && picked.kind === "provisionWifi") throw this.changedError();
        if (picked.kind === "provisionWifi") return this.configureWifi(scope);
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
     * Unified, low-friction 4-mode Near-DAP setup (NearLink / USB Direct / Wi-Fi / Idle) and device tools.
     */
    async configureConnection(context = {}) {
        this.host._assertConnectionEditable({ "nearDap.mode": true });
        const state = this._readState();
        const mac = boardMac(context.mac);
        const endpoint =
            context.endpoint ||
            (context.deviceId?.startsWith("neardap:wifi:") ? context.deviceId.slice("neardap:wifi:".length) : "");
        const requested = normalizeSerialPortName(
            context.port ||
                (context.transportKind === "tcp" || mac ? "" : portFromNearDapDeviceId(context.deviceId || ""))
        );
        const scoped = Boolean(mac || endpoint || requested);
        const boards = context.board ? [context.board] : scoped && !requested ? [] : await this._listSerialBoards();
        const contextBoard = requested
            ? boards.find((b) => canonicalPortKey(b.port) === canonicalPortKey(requested))
            : null;
        if (requested && (!contextBoard || (mac && boardMac(contextBoard.localMac) !== mac))) throw this.changedError();
        const contextPort = requested;
        const boardMode = contextBoard ? String(contextBoard.boardMode || "IDLE").toLowerCase() : "";
        const hintedPort = contextPort || (!scoped && boards.length === 1 ? boards[0].port : "");
        const pinnedMac = contextBoard?.pinnedMac || (!scoped && boards.length === 1 ? boards[0].pinnedMac : "");
        const activeSummary = this._activeSummary(state);
        const titleTarget = [mac, contextPort, endpoint ? "Wi-Fi " + parseNearDapWifiHost(endpoint).address : ""]
            .filter(Boolean)
            .join(" · ");
        const title = titleTarget
            ? this._t("neardap.configTitleTarget", { target: titleTarget })
            : this._t("neardap.configTitle");
        const placeHolder = activeSummary
            ? this._t("neardap.configPlaceholderActive", { summary: activeSummary })
            : this._t("neardap.configPlaceholder");

        const wifiDesc =
            boardMode === "wifi" && endpoint
                ? this._t("neardap.activeBadge", { target: parseNearDapWifiHost(endpoint).address })
                : contextBoard?.wifiSaved
                  ? contextBoard.wifiSsid
                      ? this._t("neardap.modeWifiDescSavedSsid", { ssid: contextBoard.wifiSsid })
                      : this._t("neardap.resumeWifi")
                  : endpoint
                    ? parseNearDapWifiHost(endpoint).address
                    : !scoped && state.wifiTarget
                      ? this._t("neardap.modeWifiDescSaved", { address: state.wifiTarget.address })
                      : this._t("neardap.modeWifiDesc");

        const items = [
            ...this._separator(this._t("neardap.sectionMode")),
            {
                label: `$(radio-tower) ${this._t("neardap.modeSleTitle")}`,
                description:
                    boardMode === "sle"
                        ? this._t("neardap.currentModeBadge")
                        : hintedPort
                          ? this._t("neardap.modeSleDescPort", { port: hintedPort })
                          : this._t("neardap.modeSleDesc"),
                kind: "sle",
                picked: boardMode === "sle"
            },
            {
                label: `$(plug) ${this._t("neardap.modeWiredTitle")}`,
                description:
                    boardMode === "wired"
                        ? this._t("neardap.currentModeBadge")
                        : hintedPort
                          ? this._t("neardap.modeWiredDescPort", { port: hintedPort })
                          : this._t("neardap.modeWiredDesc"),
                kind: "wired",
                picked: boardMode === "wired"
            },
            {
                label: `$(rss) ${this._t("neardap.modeWifiTitle")}`,
                description: wifiDesc,
                kind: "wifi",
                picked: boardMode === "wifi"
            },
            ...(contextBoard
                ? [
                      {
                          label: `$(circle-slash) ${this._t("neardap.modeIdleTitle")}`,
                          description:
                              boardMode === "idle"
                                  ? this._t("neardap.currentModeBadge")
                                  : this._t("neardap.modeIdleDesc"),
                          kind: "idle",
                          picked: boardMode === "idle"
                      }
                  ]
                : []),
            ...this._separator(this._t("neardap.sectionTools")),
            {
                label: `$(link) ${this._t("neardap.pairManageItem")}`,
                description: pinnedMac
                    ? this._t("neardap.pairManageDescPinned", { mac: pinnedMac })
                    : this._t("neardap.pairManageDesc"),
                kind: "pair"
            },
            ...(contextBoard
                ? [
                      {
                          label: `$(broadcast) ${this._t("neardap.wifiProvisionItem")}`,
                          description: this._t("neardap.wifiProvisionDesc"),
                          kind: "provisionWifi"
                      }
                  ]
                : []),
            {
                label: `$(lightbulb) ${this._t("neardap.identifyItem")}`,
                description: this._t("neardap.identifyDesc"),
                kind: "identify"
            },
            {
                label: `$(sync) ${this._t("neardap.rebootItem")}`,
                description: this._t("neardap.rebootDesc"),
                kind: "reboot"
            }
        ];

        const choices = scoped && !contextPort ? items.filter((item) => item.kind === "wifi") : items;
        const picked = await this.vscode.window.showQuickPick(choices, { title, placeHolder });
        if (!picked) return null;
        if (scoped && !contextPort && picked.kind !== "wifi") throw this.changedError();
        const scope = { preferredPort: contextPort, expectedMac: mac || boardMac(contextBoard?.localMac) };
        if (picked.kind === "sle" || picked.kind === "wired" || picked.kind === "idle") {
            return this._configureSerialMode(picked.kind, { boards, contextPort, state });
        }
        if (picked.kind === "wifi") {
            const savedMac = boardMac(this._workspaceState()?.get?.(CACHE_KEYS.nearDapSelection)?.wifiMac);
            return this._configureWifiMode({
                board: contextBoard || (!scoped && boards.find((b) => savedMac && boardMac(b.localMac) === savedMac)),
                contextPort,
                state: scoped
                    ? {
                          ...state,
                          isWifi: Boolean(endpoint && state.isWifi && state.wifiTarget?.canonical === endpoint),
                          wifiTarget: endpoint ? parseNearDapWifiHost(endpoint) : null,
                          wifiRaw: endpoint
                      }
                    : state,
                scope,
                scoped
            });
        }
        if (picked.kind === "provisionWifi") return this.configureWifi(scope);
        if (picked.kind === "pair") return this.managePairing(scope);
        if (picked.kind === "identify") return this.identifyBoard(scope);
        if (picked.kind === "reboot") return this.rebootBoard(scope);
        return null;
    }

    async _pickSerialBoard(placeHolder, options = {}) {
        const config = this._config();
        const currentPort = this._readState(config).port;
        const preferredPort = normalizeSerialPortName(options.preferredPort || "");
        const boards = await this._listSerialBoards();

        if (preferredPort) {
            const matched = boards.find((board) => canonicalPortKey(board.port) === canonicalPortKey(preferredPort));
            if (!matched || (options.expectedMac && boardMac(matched.localMac) !== options.expectedMac)) {
                throw this.changedError();
            }
            return { port: matched.port, boards };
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
                    description: this._boardStatusText(device),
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

    /**
     * Discovers READY Near-DAP Wi-Fi probes on the LAN (UDP broadcast + mDNS + direct TCP hints) and selects one.
     */
    async discoverWifiBoards() {
        this.host._assertConnectionEditable({ "nearDap.wifiHost": true });
        const discoverFn = this._discoverWifiProbes || ((opts) => this.control.discoverNearDapWifiProbes(opts));
        const probes = await this._withProgress(this._t("neardap.wifiDiscovering"), () =>
            discoverFn({ timeoutMs: 700 })
        );
        if (!Array.isArray(probes) || !probes.length) {
            this.vscode.window?.showWarningMessage?.(this._t("neardap.wifiDiscoverEmpty"));
            return false;
        }
        for (const probe of probes) this._recordWifiTelemetry?.(probe);
        const picked = await this.vscode.window.showQuickPick(
            probes.map((probe) => {
                const rssiLabel = this._t(`neardap.rssi.${classifyRssiLevel(probe.rssi)}`);
                const rssiText = probe.rssi !== null ? `${rssiLabel} (${probe.rssi} dBm)` : "";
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
        return this._applyWifiSelection(picked.probe.endpoint, boardMac(picked.probe.mac));
    }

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
            await this.control.identifyNearDapBoard(port, {
                durationMs,
                highBaudrate: this._highBaudrate(),
                expectedLocalMac
            });
        });
        this.vscode.window?.showInformationMessage?.(this._t("neardap.identifyDone", { port }));
        return true;
    }

    async rebootBoard(options = {}) {
        this.host._assertConnectionEditable({ "nearDap.mode": true });
        const pickedBoard = await this._pickSerialBoard(this._t("neardap.rebootPickBoard"), options);
        if (!pickedBoard) return null;
        const { port, boards } = pickedBoard;
        const expectedLocalMac = boards.find(
            (board) => canonicalPortKey(board.port) === canonicalPortKey(port)
        )?.localMac;
        await this._withProbe(async () => {
            await this.control.rebootNearDapBoard(port, { highBaudrate: this._highBaudrate(), expectedLocalMac });
            resetNearDapDiscoveryCache();
            this._clearCache?.();
        });
        await this.refreshSelection();
        this.vscode.window?.showInformationMessage?.(this._t("neardap.rebootDone", { port }));
        return true;
    }

    async _applySymmetricBind(port, board, boards, peerMac) {
        const localPeerBoard = boards.find(
            (item) =>
                item.port &&
                canonicalPortKey(item.port) !== canonicalPortKey(port) &&
                boardMac(item.localMac) === boardMac(peerMac)
        );
        this.assertSelection("sle", port, "", board.localMac);
        this.assertPeerSelection(peerMac);
        await this._withProbe(async () => {
            const highBaudrate = this._highBaudrate();
            const primaryInfo = await this.control.configureNearDapPeer(port, peerMac, {
                switchToSle: true,
                waitForReady: !localPeerBoard,
                highBaudrate,
                expectedLocalMac: board.localMac
            });
            this._observeBoard(primaryInfo);
            if (localPeerBoard && board.localMac) {
                const peerInfo = await this.control.configureNearDapPeer(localPeerBoard.port, board.localMac, {
                    switchToSle: true,
                    waitForReady: true,
                    highBaudrate,
                    expectedLocalMac: localPeerBoard.localMac
                });
                this._observeBoard(peerInfo);
            }
            await this._ensureNearDapBackendSelected(this._config());
            await this._updateSelection({
                peer: "",
                peerSave: false,
                port,
                serialMac: boardMac(board.localMac),
                mode: "sle"
            });
        }).finally(() => this.refreshSelection());

        const message = localPeerBoard
            ? this._t("neardap.pairMutualDone", {
                  boardA: port,
                  boardB: localPeerBoard.port,
                  peer: peerMac
              })
            : this._t("neardap.pairPinnedDone", { port, peer: peerMac });
        this.vscode.window?.showInformationMessage?.(message);
        return true;
    }

    /**
     * Symmetric NearLink peer binding workflow (no Host/Target distinction, auto-persisted).
     */
    async managePairing(options = {}) {
        this.host._assertConnectionEditable({ "nearDap.peer": true });
        const pickedBoard = await this._pickSerialBoard(this._t("neardap.pairPickBoard"), options);
        if (!pickedBoard) return null;

        const { port, boards } = pickedBoard;
        const highBaudrate = this._highBaudrate();
        const board = await this._withProbe(() => this.control.readNearDapBoardInfo(port, { highBaudrate }));
        const expected = boardMac(boards.find((b) => canonicalPortKey(b.port) === canonicalPortKey(port))?.localMac);
        if (expected && boardMac(board.localMac) !== expected) throw this.changedError();
        const pinSummary = board.peerPinned
            ? this._t("neardap.pairStatusPinned", { mac: board.pinnedMac || "MAC" })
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
            { placeHolder: this._t("neardap.pairPickAction", { port, status: pinSummary }) }
        );
        if (!action) return null;

        if (action.value === "scan") {
            const scanResult = await this._withProgress(this._t("neardap.pairScanning", { port }), () =>
                this._withProbe(() => this.control.scanNearDapTargets(port, { highBaudrate }))
            ).catch(() => ({ targets: [] }));
            const byMac = new Map();
            for (const other of boards) {
                const otherMac = boardMac(other.localMac);
                if (!otherMac || otherMac === boardMac(board.localMac)) continue;
                byMac.set(otherMac, {
                    mac: otherMac,
                    rssi: null,
                    pinnedTo: boardMac(other.pinnedMac),
                    usbPort: other.port
                });
            }
            for (const target of scanResult?.targets || []) {
                const mac = boardMac(target.mac);
                if (!mac || mac === boardMac(board.localMac)) continue;
                const prev = byMac.get(mac);
                byMac.set(mac, {
                    mac,
                    rssi: target.rssi,
                    pinnedTo: target.pinnedTo || prev?.pinnedTo || "",
                    usbPort: prev?.usbPort || ""
                });
            }
            const peers = [...byMac.values()];
            if (!peers.length) {
                this.vscode.window?.showWarningMessage?.(this._t("neardap.pairNoTargets"));
                return false;
            }
            const peerItem = await this.vscode.window.showQuickPick(
                peers.map((peer) => {
                    const pinLabel = !peer.pinnedTo
                        ? this._t("neardap.pairTargetFree")
                        : peer.pinnedTo === board.localMac
                          ? this._t("neardap.pairTargetPinnedSelf")
                          : this._t("neardap.pairTargetPinnedOther", { peer: peer.pinnedTo });
                    const desc = [
                        peer.usbPort ? `USB ${peer.usbPort}` : "",
                        typeof peer.rssi === "number" ? `${peer.rssi} dBm` : "",
                        pinLabel
                    ]
                        .filter(Boolean)
                        .join(" · ");
                    return { label: peer.mac, description: desc, mac: peer.mac };
                }),
                { placeHolder: this._t("neardap.pairPickTarget", { mac: board.localMac || port }) }
            );
            if (!peerItem) return null;
            return this._applySymmetricBind(port, board, boards, peerItem.mac);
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
            return this._applySymmetricBind(port, board, boards, targetMac);
        }

        if (action.value === "clear" || action.value === "unpair") this.assertPeerSelection("ANY");
        if (action.value === "clear") {
            await this._withProbe(async () => {
                const info = await this.control.configureNearDapPeer(port, "ANY", {
                    highBaudrate,
                    expectedLocalMac: board.localMac
                });
                this._observeBoard(info);
                if (canonicalPortKey(this._readState().port) === canonicalPortKey(port)) {
                    await this._updateSelection({ peer: "", peerSave: false });
                }
            });
            await this.refreshSelection();
            this.vscode.window?.showInformationMessage?.(this._t("neardap.pairClearedDone", { port }));
            return true;
        }

        if (action.value === "unpair") {
            await this._withProbe(async () => {
                const info = await this.control.unpairNearDapBoard(port, {
                    highBaudrate,
                    expectedLocalMac: board.localMac
                });
                if (info) this._observeBoard(info);
            });
            await this.refreshSelection();
            this.vscode.window?.showInformationMessage?.(this._t("neardap.pairUnpairedDone", { port }));
            return true;
        }
        return null;
    }

    async _pickWifiSsid() {
        while (true) {
            let locationDenied = false;
            const networks = await this._withProgress(this._t("neardap.wifiScanning"), () =>
                this.control.scanWifiNetworks({
                    onFailure: (reason) => {
                        if (reason === "location_denied") locationDenied = true;
                    }
                })
            );
            if (!networks.length) {
                if (locationDenied) {
                    this.vscode.window?.showWarningMessage?.(this._t("neardap.wifiLocationDenied"));
                }
                break;
            }
            const picked = await this.vscode.window.showQuickPick(
                [
                    ...networks.map(({ ssid, signal, connected }) => ({
                        label: ssid.replaceAll("$(", "\\$("),
                        description: [connected ? this._t("neardap.wifiConnected") : "", signal + "%"]
                            .filter(Boolean)
                            .join(" · "),
                        ssid
                    })),
                    { label: this._t("neardap.wifiRescan"), rescan: true },
                    { label: this._t("neardap.wifiManualSsid") }
                ],
                { placeHolder: this._t("neardap.wifiPickSsid") }
            );
            if (!picked) return undefined;
            if (picked.rescan) continue;
            if (picked.ssid) return picked.ssid;
            break;
        }
        return this.vscode.window.showInputBox({
            prompt: this._t("neardap.wifiEnterSsid"),
            placeHolder: "MyLab-2.4G",
            validateInput: (val) => {
                try {
                    validateWifiProvisionParams({ ssid: val, password: "" });
                    return null;
                } catch {
                    return this._t("err.NEARDAP_WIFI_PARAM_INVALID");
                }
            }
        });
    }

    /**
     * Streamlined 2-step Wi-Fi provisioning (Open AP or WPA2/WPA3, auto-persisted on board).
     */
    async configureWifi(options = {}) {
        this.host._assertConnectionEditable({ "nearDap.wifiHost": true });
        const pickedBoard = await this._pickSerialBoard(this._t("neardap.wifiPickBoard"), options);
        if (!pickedBoard) return null;
        const { port, boards } = pickedBoard;
        const board = boards.find((item) => canonicalPortKey(item.port) === canonicalPortKey(port));
        const expectedLocalMac = board?.localMac;

        const ssid = await this._pickWifiSsid();
        if (ssid === undefined) return null;

        const password = await this.vscode.window.showInputBox({
            prompt: this._t("neardap.wifiEnterPassword"),
            password: true,
            validateInput: (val) => {
                try {
                    validateWifiProvisionParams({ ssid, password: val });
                    return null;
                } catch {
                    return this._t("err.NEARDAP_WIFI_PARAM_INVALID");
                }
            }
        });
        if (password === undefined) return null;

        const provisioned = await this._withProgress(
            this._t("neardap.wifiProvisioning", { port }),
            async (progress, token) => {
                const abort = new AbortController();
                if (token.isCancellationRequested) abort.abort();
                const subscription = token.onCancellationRequested(() => abort.abort());
                try {
                    return await this._withProbe(async () => {
                        const result = await this.control.configureNearDapWifi(
                            port,
                            { ssid, password },
                            {
                                highBaudrate: this._highBaudrate(),
                                expectedLocalMac,
                                signal: abort.signal,
                                onProgress: (status) => {
                                    if (status.state !== "READY") this._observeWifiProgress(board, status);
                                    progress.report({
                                        message: this._formatWifiProgress(status.state, status.ipv4, status.info)
                                    });
                                }
                            }
                        );
                        this.assertSelection("wifi", "", result.host, result.localMac);
                        await this._ensureNearDapBackendSelected(this._config());
                        await this._updateSelection({
                            wifiHost: result.host,
                            wifiMac: boardMac(result.localMac || expectedLocalMac),
                            mode: "wifi"
                        });
                        return result;
                    });
                } finally {
                    subscription?.dispose();
                }
            },
            true
        ).catch(async (error) => {
            if (error.code === "NEARDAP_CANCELLED") this._forgetWifi?.(boardMac(expectedLocalMac));
            await this.host._connectedProbes?.refresh?.();
            throw error;
        });

        if (provisioned?.host) {
            if (board) this._observeWifiProgress(board, provisioned);
            else {
                this._recordWifiTelemetry?.({
                    endpoint: provisioned.host,
                    mac: provisioned.localMac || expectedLocalMac,
                    rssi: provisioned.rssi,
                    channel: provisioned.channel
                });
            }
        }
        await this.refreshSelection();
        this.vscode.window?.showInformationMessage?.(this._t("neardap.wifiReadyDone", { endpoint: provisioned.host }));
        return true;
    }
}

module.exports = { NearDapActions };
