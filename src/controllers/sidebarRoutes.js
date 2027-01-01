"use strict";
const { CACHE_KEYS } = require("../cacheKeys");
const { connectedProbeId } = require("../validation");
const { commandArea, COMMAND_FAILURE_TITLES } = require("../services/noticeService");
const { serializeError, toUiError } = require("../services/errorEnvelope");
const { RtosViewService } = require("../services/rtosViewService");
const { savePreference } = require("../services/frontendSettings");
const { isBuildBeforeFlashEnabled } = require("../services/preFlashBuild");
const { SHARED_ROUTES, routeFor } = require("./webviewRoutes");

const REPOSITORY_URL = "https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug";

// Runs a sidebar button's command and tells the view how it ended.
async function executeCommand({ host, post }, message) {
    const cmd = message.cmd;
    const backendCmd = host._backendRouter?.getCommand?.(cmd);
    const area = backendCmd?.area || commandArea(cmd);
    // A new run replaces what this command last reported, but not the progress of a run
    // still in flight (a second click is refused by the handler instead).
    if (!host._notices.get(area, cmd)?.busy) host._notices.clear(area, cmd);
    const revision = host._notices.revision;
    let result;
    try {
        if (Object.hasOwn(host.commandHandlers, cmd) && typeof host.commandHandlers[cmd] === "function") {
            result = await host.commandHandlers[cmd]();
        } else if (host._backendRouter?.hasConfigCommand?.(cmd)) {
            result = await host._backendRouter.handleConfigCommand(cmd);
        } else if (backendCmd) {
            result = await host._backendRouter.handleCommand(cmd);
        } else {
            throw Object.assign(new Error(host._t("msg.commandNotRegistered", { cmd })), {
                i18nKey: "msg.commandNotRegistered",
                i18nParams: { cmd }
            });
        }
        // A handler that reported its own failure leaves a notice; otherwise say it failed.
        if (result === false && host._notices.revision === revision)
            host._notices.notify(area, cmd, { level: "error", key: "sb.commandFailed" });
    } catch (error) {
        result = false;
        console.error("Command failed:", error.message);
        if (!error.reported)
            host._notices.notify(area, cmd, {
                level: "error",
                titleKey: COMMAND_FAILURE_TITLES[cmd] || backendCmd?.failureTitleKey,
                error
            });
    }
    // The footer only tracks that the command finished; messages live in the notices.
    post({ type: result === null ? "commandCancelled" : result === false ? "commandError" : "commandSuccess", cmd });
    // Progress that ended without a result notice (e.g. a debug session that started) goes away.
    if (result !== false && host._notices.get(area, cmd)?.busy) host._notices.clear(area, cmd);
}

function initCheck({ host, post, vscode, view }) {
    host._getMemoryAnalysisController().refresh();
    post({ type: "buildBeforeFlashStatus", enabled: isBuildBeforeFlashEnabled(vscode) });
    host._deploymentController
        ?.refresh(post)
        .catch((error) => console.error("Deployment state failed:", error.message));
    host._sidebarReady = true;
    host._sidebarDataBreakpoints?.changed();
    // Acknowledge the webview's init check directly
    post({ type: "initSuccess" });
    if (host._postBackendStatus && host._backendRouter) host._postBackendStatus(post);
    else if (host._samplingConfiguration) post(host._samplingConfiguration.status());
    if (host._connectedProbes.driverSwitching) post({ type: "probeDriverSwitch", busy: true });
    host._connectedProbes.lastMessage = "";
    host._connectedProbes.startMonitor();
    // A rebuilt sidebar gets back the notices that are still current.
    host._notices.replay(post);
    if (view?.visible !== false) host._extensionUpdates?.refresh().catch(console.error);
    host._syncSidebarTarget(post);
    host._syncChipInfo(post);
    host._svdManager.syncStatus().catch((error) => console.error("SVD status check failed:", error.message));
    host._postPeripheralDebugStatus(post);
    host._rttTerminals.postStatus(post);
    const backendStatus = host._samplingConfiguration?.status?.();
    const usesLegacyHealth = !backendStatus || backendStatus.usesLegacyHealthChannel !== false;
    if (usesLegacyHealth || host._openOcdStatusService.status?.state === "hidden")
        post({ type: "openocdStatus", ...host._openOcdStatusService.status });
    host.refreshOpenOcdStatus(false);
    if (host._lastAgentAccess) post({ type: "agentAccess", ...host._lastAgentAccess });
    if (host._kittyLinkService) post({ type: "kittyLinkStatus", ...host._kittyLinkService.status() });
    void host._kittyLinkService?.refreshSlots?.({ quiet: true }).catch(() => {});
}

// Requests of the peripheral view, each answered with its result message.
const PERIPHERAL_REQUESTS = {
    peripheralCatalogRequest: async (host) => ({
        type: "peripheralCatalog",
        ...(await host._peripheralViewService.catalog())
    }),
    peripheralRegistersRequest: async (host, message) => ({
        type: "peripheralRegisters",
        ...(await host._peripheralViewService.registers(message.name))
    }),
    peripheralReadRequest: async (host, message) => ({
        type: "peripheralReadResult",
        ...(await host._peripheralViewService.read(message.targets, message.accessGeneration))
    }),
    peripheralWriteRequest: async (host, message) => {
        if (typeof message.target !== "string" || !message.target.trim() || message.target.length > 256)
            throw new Error("Invalid peripheral target");
        if (typeof message.value !== "string" || !message.value.trim() || message.value.length > 128)
            throw new Error("Invalid peripheral value");
        const result = await host._svdPeripheralService.writeFromUi({
            ...(message.accessGeneration === undefined ? {} : { accessGeneration: message.accessGeneration }),
            writes: [{ target: message.target, value: message.value.trim() }]
        });
        return { type: "peripheralWriteResult", target: message.target, result };
    }
};

// Any failure, including a missing SVD, goes back to the peripheral view as peripheralError.
async function peripheralRequest({ host, post: send }, message) {
    const post = (payload) =>
        send({
            ...payload,
            requestGeneration: message.accessGeneration,
            requestSvdPath: message.svdPath,
            ...(message.poll === true ? { requestPoll: true } : {})
        });
    const operation = message.type;
    // Polls run at 20 Hz; state changes already reach the view from the sampling status.
    if (host._peripheralAccessService && message.poll !== true) host._postPeripheralDebugStatus(send);
    try {
        if (["peripheralReadRequest", "peripheralWriteRequest"].includes(operation))
            host._samplingConfiguration?.assertAvailable("peripherals");
        const svdPath = await host._svdManager.currentPath();
        if (!svdPath) throw new Error(host._t("peripheral.configureSvdFirst"));
        if (
            (message.svdPath && message.svdPath !== svdPath) ||
            (message.accessGeneration !== undefined &&
                message.accessGeneration !== host._peripheralAccessService?.status().generation)
        )
            throw Object.assign(new Error("Peripheral request target changed"), { code: "DEBUG_STATE_CHANGED" });
        post(await PERIPHERAL_REQUESTS[operation](host, message));
    } catch (error) {
        post({
            type: "peripheralError",
            operation,
            target: operation === "peripheralWriteRequest" ? message.target : undefined,
            code: error.code,
            message: error.i18nKey ? host._t(error.i18nKey, error.i18nParams) : error.message || String(error),
            ...(operation === "peripheralWriteRequest"
                ? {
                      writeAcknowledged: error.details?.writeAcknowledged === true,
                      resultUnknown: error.details?.resultUnknown === true
                  }
                : {})
        });
    }
}

const PROBE_ACTIONS = {
    acceptTargetChip: async (host) => {
        host._assertConnectionEditable({ probeSerial: true });
        await host._probeConnectionService.acceptTargetMismatch();
        await host._connectedProbes.refresh();
    },
    selectProbeDriver: (host, message) =>
        host._connectedProbes.changeDriver(
            message.driver,
            connectedProbeId(message.deviceId) ? { deviceId: message.deviceId } : null
        ),
    selectConnectedProbe: (host, message) => host._connectedProbes.select(message.deviceId),
    probeCardAction: (host, message) => host._connectedProbes.runCardAction(message),
    refreshConnectedProbes: async (host) => {
        host._connectedProbes.inventory().resetBackoff();
        await host._connectedProbes.refreshContributors?.();
        await host._connectedProbes.refresh();
        const status = host._samplingConfiguration?.status?.();
        const canScan = status?.capabilities?.targetScan?.state === "available";
        if (canScan && (await host._connectedProbes.readTargets("user"))) await host._connectedProbes.refresh();
    }
};

async function probeAction({ host, post }, message) {
    try {
        await PROBE_ACTIONS[message.type](host, message);
    } catch (error) {
        if (message.type === "selectProbeDriver") {
            // The driver service already reports its own failures through the same notice.
            if (host._notices.get("config", "probe-driver")?.level !== "error")
                host._notices.notify("config", "probe-driver", {
                    level: "error",
                    titleKey: "notice.driverSwitchFailed",
                    error
                });
        } else {
            host._notices.notify("config", "probe-selection", { level: "error", error });
            post({
                type: "commandError",
                diagnostic: serializeError(error),
                error: error.i18nKey ? host._t(error.i18nKey, error.i18nParams) : error.message || String(error)
            });
        }
        host._connectedProbes
            .refresh()
            .catch((refreshError) => console.error("Probe inventory check failed:", refreshError.message));
        if (message.type === "selectProbeDriver")
            post({ type: "probeDriverSwitch", busy: host._connectedProbes.driverSwitching });
    }
}

// Writes are serialized by the write controller; a failure only posts writeResult, never a global error, and a value
// superseded while queued posts nothing.
async function writeVariable(page, message) {
    const { host, post } = page;
    const name = String(message.name || "").trim();
    const seq = message.seq;
    try {
        host._samplingConfiguration?.assertAvailable("variables");
        const result = await host._writes.queueUiWrite(name, message.value, {
            requestedAt: Date.now(),
            ...(message.fromWatch === true
                ? { fromWatch: true, binding: message.binding, writeContext: message.writeContext, seq, owner: page }
                : {})
        });
        if (!result) return;
        const r = result.results && result.results[0];
        post({
            type: "writeResult",
            ok: true,
            name,
            value: r ? r.readBack : message.value,
            valueText: r ? r.readBackText : null,
            seq
        });
    } catch (error) {
        post({ type: "writeResult", ok: false, name, seq, ...toUiError(error) });
    }
}

const SIDEBAR_ROUTES = {
    ...SHARED_ROUTES,
    getAgentPermissions: ({ host, post }) => post(host._agentPermissions.status()),
    refreshKittyLinkStatus: async ({ host, post }) => {
        await host._kittyLinkService?.refreshSlots?.({ quiet: false });
        post({ type: "kittyLinkStatus", ...host._kittyLinkService?.status?.() });
    },
    kittyLinkConnectSlot: async ({ host, post }, message) => {
        const slot = Number(message.slot);
        try {
            await host._kittyLinkService.connectInteractive({ slot });
        } catch (error) {
            post({ type: "kittyLinkError", message: error.message || String(error) });
        }
    },
    writeBackToConfig: async ({ vscode }, message) => {
        const { findConfigMacroCandidates, applyConfigMacroUpdate } = require("../services/configWriteBack");
        const workspaceRoot = vscode.workspace?.workspaceFolders?.[0]?.uri?.fsPath || "";
        if (!workspaceRoot) {
            vscode.window.showWarningMessage("请先打开工作区再执行参数写回。");
            return;
        }
        const items = Array.isArray(message.items) ? message.items : [];
        if (!items.length) {
            vscode.window.showInformationMessage("当前实时读写列表中没有可写回的数值变量，请先启动采样或添加写入变量。");
            return;
        }
        const pickedVar =
            items.length === 1
                ? items[0]
                : await vscode.window.showQuickPick(
                      items.map((item) => ({
                          label: `${item.name} = ${item.value}`,
                          description: item.source === "write" ? "实时写入" : "实时读取",
                          item
                      })),
                      { title: "选择要写回 config 头的实时变量" }
                  ).then((pick) => pick?.item || null);
        if (!pickedVar) return;
        const candidates = await findConfigMacroCandidates({
            workspaceRoot,
            presetId: String(message.presetId || ""),
            symbolName: pickedVar.name,
            value: pickedVar.value
        });
        if (!candidates.length) {
            vscode.window.showWarningMessage(
                `未在 config/*_2027/*.h 中找到与 ${pickedVar.name} 匹配的数值 #define 宏。`
            );
            return;
        }
        const pickedMacro = await vscode.window.showQuickPick(
            candidates.map((cand) => ({
                label: `#define ${cand.macro}  ${cand.oldValue} → ${cand.newValue}`,
                description: `${cand.relPath}:${cand.line}`,
                cand
            })),
            { title: `确认写回 ${pickedVar.name} = ${pickedVar.value}` }
        );
        if (!pickedMacro?.cand) return;
        try {
            const res = await applyConfigMacroUpdate(pickedMacro.cand);
            vscode.window.showInformationMessage(
                `已写回 ${res.macro} = ${res.newValue} (${res.relPath}:${res.line})`
            );
        } catch (error) {
            vscode.window.showErrorMessage(`写回配置失败：${error.message}`);
        }
    },
    kittyLinkBuildAndFlashSlot: async ({ host, post, vscode }, message) => {
        const slot = Number(message.slot);
        const { runSlotBuild } = require("../services/kittyLinkBindings");
        const { runDownload } = require("../services/flashCommand");
        try {
            if (!host._kittyLinkService._ownsSlot(slot)) {
                await host._kittyLinkService.connectInteractive({ slot });
            }
            const probeId = host._kittyLinkService.virtualProbeIdForSlot(slot);
            if (probeId) {
                await host._connectedProbes?.refresh?.().catch(() => {});
                await host._connectedProbes?.select?.(probeId).catch(() => {});
            }
            const binding = host._kittyLinkService.getSlotBinding(slot);
            if (binding) {
                await host._kittyLinkService.applyBindingForSlot(slot);
                if (binding.buildCommand || binding.cmakePreset) {
                    if ((await vscode.workspace?.saveAll?.(false)) === false) {
                        throw new Error("Could not save all files before building");
                    }
                    await runSlotBuild({
                        vscode,
                        runner: host._flashService?.runner,
                        binding
                    });
                }
            }
            await runDownload(host, vscode, { skipPreFlashBuild: true });
            post({ type: "kittyLinkStatus", ...host._kittyLinkService.status() });
        } catch (error) {
            post({ type: "kittyLinkError", message: error.message || String(error) });
        }
    },
    kittyLinkBuildAndFlashAll: async ({ host, post, vscode }) => {
        const { runSlotBuild } = require("../services/kittyLinkBindings");
        const { runDownload } = require("../services/flashCommand");
        try {
            await host._kittyLinkService.refreshSlots?.({ quiet: true }).catch(() => {});
            const status = host._kittyLinkService.status();
            const targets = (status.slots || []).filter((slot) => slot.online && slot.binding);
            if (!targets.length) {
                throw new Error("没有已绑定且在线的 KittyLink 接收端");
            }
            if ((await vscode.workspace?.saveAll?.(false)) === false) {
                throw new Error("Could not save all files before building");
            }
            for (const target of targets) {
                if (!host._kittyLinkService._ownsSlot(target.slot)) {
                    await host._kittyLinkService.connectInteractive({ slot: target.slot });
                }
                const probeId = host._kittyLinkService.virtualProbeIdForSlot(target.slot);
                if (probeId) {
                    await host._connectedProbes?.refresh?.().catch(() => {});
                    await host._connectedProbes?.select?.(probeId).catch(() => {});
                }
                const binding = host._kittyLinkService.getSlotBinding(target.slot);
                if (binding) {
                    await host._kittyLinkService.applyBindingForSlot(target.slot);
                    if (binding.buildCommand || binding.cmakePreset) {
                        await runSlotBuild({
                            vscode,
                            runner: host._flashService?.runner,
                            binding
                        });
                    }
                }
                await runDownload(host, vscode, { skipPreFlashBuild: true });
            }
            post({ type: "kittyLinkStatus", ...host._kittyLinkService.status() });
        } catch (error) {
            post({ type: "kittyLinkError", message: error.message || String(error) });
        }
    },
    kittyLinkConnectAll: async ({ host, post }) => {
        try {
            await host._kittyLinkService.connectAllOnlineInteractive();
        } catch (error) {
            post({ type: "kittyLinkError", message: error.message || String(error) });
        }
    },
    kittyLinkConnectRemote: async ({ host, post }) => {
        try {
            await host._kittyLinkService.connectInteractive({ remote: true });
        } catch (error) {
            post({ type: "kittyLinkError", message: error.message || String(error) });
        }
    },
    kittyLinkDisconnect: async ({ host, post }) => {
        await host._kittyLinkService.disconnect().catch(() => {});
        post({ type: "kittyLinkStatus", ...host._kittyLinkService.status() });
    },
    kittyLinkDisconnectSlot: async ({ host, post }, message) => {
        await host._kittyLinkService.disconnectSlot(Number(message.slot)).catch(() => {});
        post({ type: "kittyLinkStatus", ...host._kittyLinkService.status() });
    },
    kittyLinkCopyAddress: async ({ vscode }, message) => {
        const address = String(message.address || "").trim();
        if (address) await vscode.env.clipboard.writeText(address);
    },
    kittyLinkCopyText: async ({ vscode }, message) => {
        const text = String(message.text || "").trim();
        if (text) await vscode.env.clipboard.writeText(text);
    },
    kittyLinkLoginGateway: async ({ host, post }) => {
        try {
            await host._kittyLinkService.connectInteractive({ authenticateOnly: true, remote: true });
        } catch (error) {
            post({ type: "kittyLinkError", message: error.message || String(error) });
        }
    },
    kittyLinkSetPairingCode: async ({ host, post }, message) => {
        try {
            await host._kittyLinkService.setFixedPairingCode(message.code);
            post({ type: "kittyLinkStatus", ...host._kittyLinkService.status() });
        } catch (error) {
            post({
                type: "commandError",
                cmd: "emberprobe.kittyLink.setPairingCode",
                error: error.message || String(error)
            });
        }
    },
    kittyLinkRevokeTrustedClients: async ({ host, post }) => {
        try {
            await host._kittyLinkService.revokeTrustedClientsInteractive();
            post({ type: "kittyLinkStatus", ...host._kittyLinkService.status() });
        } catch (error) {
            post({
                type: "commandError",
                cmd: "emberprobe.kittyLink.revokeTrustedClients",
                error: error.message || String(error)
            });
        }
    },
    setAgentFullAccess: async ({ host, post }, message) => {
        try {
            post(await host._agentPermissions.setEnabled(message.enabled));
        } catch (error) {
            post({ ...host._agentPermissions.status(), error: error.message });
        }
    },
    getMcpClients: async ({ host, post }) => post(await host._mcpRegistration.clientStatuses()),
    checkMcpConnection: async ({ host, post }) => {
        let result;
        try {
            result = await host._mcpRegistration.checkConnection();
        } catch {
            result = { state: "initialize" };
        }
        post({ type: "mcpConnection", ...result });
    },
    mcpClientAction: async ({ host, post }, message) => {
        let failure;
        try {
            await host._mcpRegistration.runClientAction(message.client, message.action);
        } catch (error) {
            failure = error.message;
        }
        post(await host._mcpRegistration.clientStatuses(failure));
    },
    executeCommand,
    initCheck,
    ...Object.fromEntries(Object.keys(PERIPHERAL_REQUESTS).map((type) => [type, peripheralRequest])),
    ...Object.fromEntries(Object.keys(PROBE_ACTIONS).map((type) => [type, probeAction])),
    editProbeAlias: async ({ host }, message) => {
        try {
            await host._connectedProbes.editAlias(message.deviceId);
            host._notices.clear("config", "probe-alias");
        } catch (error) {
            host._notices.notify("config", "probe-alias", { level: "error", error });
        }
    },
    writeVariable,
    cancelSidebarWrite: (page, message) =>
        page.host._writes.cancelUiWrite(String(message.name || "").trim(), message.seq, page),
    noticeDismiss: ({ host }, message) => host._notices.dismiss(message.area, message.id),
    memoryRefresh: ({ host }) => host._getMemoryAnalysisController().refresh(),
    setBuildBeforeFlash: async ({ host, post, vscode }, message) => {
        const enabled = message.enabled === true;
        try {
            await savePreference(vscode, "flash.buildBeforeFlash", enabled);
            host._notices.clear("flash", "build-before-flash");
        } catch (error) {
            host._notices.notify("flash", "build-before-flash", { level: "error", error });
        }
        post({ type: "buildBeforeFlashStatus", enabled: isBuildBeforeFlashEnabled(vscode) });
    },
    memorySelectSource: async ({ host, post }) => {
        try {
            await host._getMemoryAnalysisController().selectSource();
        } catch (error) {
            post({
                type: "memoryAnalysis",
                state: "error",
                key: "memory.failed",
                message: error.message,
                code: error.code
            });
        }
    },
    rtosRefresh: async ({ host, post }, message) => {
        host._rtosViewService ||= new RtosViewService(host._debugBridge, {
            isBackendUnsupported: () =>
                host._samplingConfiguration?.status().capabilities?.rtos?.state === "unsupported"
        });
        const identity = host._rtosViewService.status();
        try {
            host._samplingConfiguration?.assertAvailable("rtos");
            post(await host._rtosViewService.refresh(message.includeStackUsage !== false));
        } catch (error) {
            post({ ...identity, type: "rtosError", message: error.message });
        }
    },
    debugSelectSession: ({ host, post }, message) => {
        try {
            host._selectDebugSession({ sessionId: message.sessionId });
            host._postPeripheralDebugStatus(post);
        } catch (error) {
            post({ ...host._rtosViewService.status(), type: "rtosError", message: error.message });
        }
    },
    openocdAction: async ({ host }, message) => {
        try {
            await host._handleOpenOcdAction(message.action);
        } catch (error) {
            host._postOpenOcdStatus({
                state: "error",
                key: error.i18nKey,
                params: error.i18nParams,
                message: error.message || String(error)
            });
        }
    },
    backendHealthAction: async ({ host, post }, message) => {
        try {
            await host._handleBackendHealthAction(message.backendId, message.action);
        } catch (error) {
            post({
                type: "backendHealthStatus",
                backendId: message.backendId,
                state: "error",
                key: error.i18nKey,
                params: error.i18nParams,
                message: error.message || String(error)
            });
        }
    },
    refreshVariables: async ({ host }) => {
        try {
            await host._elfView.refreshBindings();
        } catch (error) {
            host._postLive({ type: "liveError", ...toUiError(error) });
        }
    },
    sidebarDataBreakpoint: async ({ host, post }, message) => {
        try {
            host._samplingConfiguration?.assertAvailable("dataBreakpoints");
            await host._sidebarDataBreakpoints.request(message);
        } catch (error) {
            post({ type: "sidebarDataBreakpointError", requestId: message.requestId, message: error.message });
        }
    },
    saveSidebarWatch: async ({ host, post }, message) => {
        try {
            await host._saveWatchList(CACHE_KEYS.sidebarWatchList, Array.isArray(message.items) ? message.items : [], {
                syncSidebar: false
            });
        } catch (error) {
            host._syncSidebarTarget(post, true);
            post({ type: "sidebarDataBreakpointError", message: error.message });
        }
    },
    saveSidebarWrite: ({ host }, message) =>
        host._saveWatchList(CACHE_KEYS.sidebarWriteList, Array.isArray(message.items) ? message.items : [], {
            syncSidebar: false
        }),
    liveToggle: async ({ host }, message) => {
        try {
            if (host._agentOps.readRunning) host._agentOps.stopReadIfRunning();
            else if (host._sampling.intent) host._sampling.stop({ variablesOnly: true });
            else {
                const items = host._context.workspaceState.get(CACHE_KEYS.sidebarWatchList) || [];
                await host._sampling.start(items, message.intervalMs, "sidebar");
            }
        } catch (error) {
            host._postConsumerStatuses({ key: error.i18nKey, params: error.i18nParams, message: error.message }, true);
        }
    },
    readChipInfo: async ({ host, post }) => {
        try {
            await host.readChipInfoAction();
        } catch (error) {
            host._postChipInfo({ state: "error", ...toUiError(error) });
        }
        try {
            await host._svdManager.syncStatus();
        } catch (error) {
            post({ type: "svdStatus", state: "error", ...toUiError(error) });
        }
    },
    chipControl: async ({ host }, message) => {
        try {
            host._samplingConfiguration?.assertAvailable("targetControl");
            await host._chipInfoService.control(message.action);
        } catch (error) {
            host._postChipInfo({ state: "error", ...toUiError(error) });
        }
    },
    cancelSvdDownload: ({ host }) => host._svdManager.cancel(),
    deploymentSelectProfile: async ({ host }, message) => {
        try {
            await host._deploymentController?.setActiveProfile(message.profileId);
        } catch (error) {
            host._notices.notify("flash", "deployment", { level: "error", error });
        }
    },
    deploymentSetIncludeBootloader: async ({ host }, message) => {
        try {
            await host._deploymentController?.setIncludeBootloader(message.enabled === true);
        } catch (error) {
            host._notices.notify("flash", "deployment", { level: "error", error });
        }
    },
    deploymentSetEnabled: async ({ host }, message) => {
        try {
            await host._deploymentController?.setEnabled(message.enabled === true);
        } catch (error) {
            host._notices.notify("flash", "deployment", { level: "error", error });
        }
    },
    deploymentSelectMode: async ({ host }, message) => {
        try {
            await host._deploymentController?.selectMode(message.mode);
        } catch (error) {
            host._notices.notify("flash", "deployment", { level: "error", error });
        }
    },
    deploymentSetDebugStrategy: async ({ host }, message) => {
        try {
            await host._deploymentController?.setDebugStrategy(message.strategy);
        } catch (error) {
            host._notices.notify("flash", "deployment", { level: "error", error });
        }
    },
    deploymentAction: async ({ host }, message) => {
        const controller = host._deploymentController;
        if (!controller) return;
        const action = String(message.action || "");
        host._notices.clear("flash", "deployment");
        try {
            if (action === "preview") await controller.previewActivePlan();
            else if (action === "wizard") await controller.runWizard();
            else if (action === "wizardInternal") await controller.runWizard({ initialMode: "internal" });
            else if (action === "wizardExternal") await controller.runWizard({ initialMode: "external" });
            else if (action === "pickProfile") await controller.pickProfile();
            else if (action === "pickDebugStrategy") await controller.pickDebugStrategy();
            else if (action === "openConfig") await controller.openConfig();
            else if (action === "trustLoader") await controller.trustActiveLoader();
            else if (action === "revokeTrust") await controller.revokeActiveLoaderTrust();
            else if (action === "syncMcu") await controller.syncMcuConfig();
        } catch (error) {
            host._notices.notify("flash", "deployment", {
                level: "error",
                titleKey: action.startsWith("wizard") ? "deployment.wizardFailed" : "deployment.previewFailed",
                error
            });
        }
    },
    openGitHub: ({ vscode }) => vscode.env.openExternal(vscode.Uri.parse(REPOSITORY_URL))
};

// The message handler of one sidebar view. Messages of unknown types are ignored.
function createSidebarHandler(host, view, vscode) {
    const page = {
        host,
        view,
        vscode,
        post: (message) => view.webview.postMessage(message),
        watchKey: CACHE_KEYS.sidebarWatchList
    };
    return async (message) => {
        const route = routeFor(SIDEBAR_ROUTES, message);
        if (route) await route(page, message);
    };
}

module.exports = { SIDEBAR_ROUTES, createSidebarHandler };
