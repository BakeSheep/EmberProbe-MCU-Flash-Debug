"use strict";

Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;

const vscode = require("vscode");
const openocdChecker = require("./openocdChecker");
const { MainViewProvider } = require("./mainViewProvider");
const { validateDebugConfiguration } = require("./services/debugConfiguration");
const { CLEANUP_COMMAND } = require("./services/legacySkillsCleanup");
const { ReplFocusRestorer } = require("./services/replFocus");
const { broadcastWebviewSettings } = require("./services/webviewSettings");
let activeProvider = null;

function activate(context) {
    const provider = new MainViewProvider(context);
    activeProvider = provider;
    const usesOpenOcdEnv = (status = provider._samplingConfiguration?.status?.()) => {
        if (typeof status?.usesOpenOcdEnvironment === "boolean") return status.usesOpenOcdEnvironment;
        if (typeof provider._backendRouter?.usesOpenOcdEnvironment === "function")
            return provider._backendRouter.usesOpenOcdEnvironment();
        return true;
    };
    const replFocus = new ReplFocusRestorer({ focusRepl: () => vscode.commands.executeCommand("workbench.debug.action.focusRepl") });
    const userSelection = [vscode.TextEditorSelectionChangeKind.Keyboard, vscode.TextEditorSelectionChangeKind.Mouse];

    const subscriptions = [
        vscode.window.registerWebviewViewProvider("mcu-vscode.mainView", provider, {
            webviewOptions: { retainContextWhenHidden: true }
        }),
        vscode.window.registerWebviewViewProvider("emberprobe.rttTerminal", provider.rttPanel, {
            webviewOptions: { retainContextWhenHidden: true }
        }),
        vscode.commands.registerCommand("mcu-vscode.rttFind", () => provider.rttPanel.find()),
        vscode.commands.registerCommand("mcu-vscode.rttClearTerminal", () => provider.rttPanel.clear()),
        vscode.commands.registerCommand("mcu-vscode.folderDebug", resource => provider.commandHandlers["mcu-vscode.debug"](resource)),
        vscode.commands.registerCommand("mcu-vscode.folderAttachDebug", resource => provider.commandHandlers["mcu-vscode.attachDebug"](resource)),
        vscode.commands.registerCommand("mcu-vscode.folderDownload", resource => provider.commandHandlers["mcu-vscode.download"](resource)),
        vscode.commands.registerCommand("mcu-vscode.openLiveWatch", () => provider.commandHandlers["mcu-vscode.openLiveWatch"]()),
        vscode.commands.registerCommand("mcu-vscode.startRtt", () => provider.commandHandlers["mcu-vscode.startRtt"]()),
        vscode.commands.registerCommand("mcu-vscode.stopRtt", () => provider.commandHandlers["mcu-vscode.stopRtt"]()),
        vscode.commands.registerCommand("mcu-vscode.showRttTerminals", () => provider.commandHandlers["mcu-vscode.showRttTerminals"]()),
        vscode.commands.registerCommand("mcu-vscode.rttSaveLog", () => provider.commandHandlers["mcu-vscode.rttSaveLog"]()),
        vscode.commands.registerCommand("mcu-vscode.rttToggleTimestamps", () => provider.commandHandlers["mcu-vscode.rttToggleTimestamps"]()),
        vscode.commands.registerCommand("mcu-vscode.rttSelectChannels", () => provider.commandHandlers["mcu-vscode.rttSelectChannels"]()),
        vscode.commands.registerCommand("mcu-vscode.selectChartBackgroundIcon", () => provider.chartBackground().select()),
        vscode.commands.registerCommand("mcu-vscode.removeChartBackgroundIcon", () => provider.chartBackground().remove()),
        // Chart tabs left open at shutdown come back with their state when VS Code restarts.
        vscode.window.registerWebviewPanelSerializer("emberprobe.liveWatch", {
            deserializeWebviewPanel: async (panel, state) => provider.restoreLiveWatchPanel(panel, state)
        }),
        vscode.commands.registerCommand(CLEANUP_COMMAND, () => provider.legacySkillsCleanup().remove()),
        vscode.commands.registerCommand("mcu-vscode.installMcpServer", () => provider.commandHandlers["mcu-vscode.installMcpServer"]()),
        vscode.commands.registerCommand("mcu-vscode.enableAgentAccess", () => provider.commandHandlers["mcu-vscode.enableAgentAccess"]()),
        vscode.commands.registerCommand("mcu-vscode.disableAgentAccess", () => provider.commandHandlers["mcu-vscode.disableAgentAccess"]()),
        vscode.commands.registerCommand("mcu-vscode.downloadOfficialSvd", () => provider.commandHandlers["mcu-vscode.downloadOfficialSvd"]()),
        vscode.commands.registerCommand("mcu-vscode.selectExistingSvd", () => provider.commandHandlers["mcu-vscode.selectExistingSvd"]()),
        vscode.commands.registerCommand("mcu-vscode.switchWorkspaceSvd", () => provider.commandHandlers["mcu-vscode.switchWorkspaceSvd"]()),
        ...(provider._backendRegistry?.allCommands?.() || []).map((entry) =>
            vscode.commands.registerCommand(entry.id, (...args) =>
                provider._backendRouter ? provider._backendRouter.handleCommand(entry.id, ...args) : entry.handler(...args)
            )
        ),
        vscode.commands.registerCommand("mcu-vscode.checkOpenOcd", async () => {
            await vscode.commands.executeCommand("workbench.view.extension.mcu-vscode-container");
            const status = provider._samplingConfiguration?.status?.();
            if (status && !usesOpenOcdEnv(status)) {
                provider._openOcdStatusService?.suppress?.();
                provider._postBackendStatus();
                const health = provider._backendRouter?.healthStatus?.(status.backend);
                if (!health || health.state === "ready") {
                    provider._notices.notify("global", "backend-health-check", {
                        level: "info",
                        key: "backend.healthReady",
                        params: { backend: status.displayName || status.backend }
                    });
                }
                return;
            }
            await provider.refreshOpenOcdStatus(true);
        }),
        vscode.commands.registerCommand("emberprobe.kittyLink.startGateway", () =>
            provider._kittyLinkService.startGatewayInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.stopGateway", async () => {
            await provider._kittyLinkService.stopGateway();
            vscode.window.showInformationMessage("KittyLink 主机网关已停止");
        }),
        vscode.commands.registerCommand("emberprobe.kittyLink.setPairingCode", () =>
            provider._kittyLinkService.setFixedPairingCodeInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.revokeTrustedClients", () =>
            provider._kittyLinkService.revokeTrustedClientsInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.connect", () =>
            provider._kittyLinkService.connectInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.connectAll", () =>
            provider._kittyLinkService.connectAllOnlineInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.addReceiver", () =>
            provider._kittyLinkService.addReceiverInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.renameReceiver", () =>
            provider._kittyLinkService.renameReceiverInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.clearReceiver", () =>
            provider._kittyLinkService.clearReceiverInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.disconnect", () =>
            provider._kittyLinkService.disconnect()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.virtualCom", () =>
            provider._kittyLinkService.configureVirtualComInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.configureUart", () =>
            provider._kittyLinkService.configureUartInteractive()
        ),
        vscode.commands.registerCommand("emberprobe.kittyLink.status", () => {
            const status = provider._kittyLinkService.status();
            const summary = status.connected
                ? `已连接 ${status.address} 槽位 ${status.slot}，CMSIS-DAP TCP ${status.bridgePort}` +
                  (status.uart?.externalComPort ? `，VOFA/外部串口 ${status.uart.externalComPort}` : "")
                : status.gatewayRunning
                  ? `主机网关运行中，配对码 ${status.gateway?.pairingCode || "见输出"}`
                  : "KittyLink 未运行";
            vscode.window.showInformationMessage(summary);
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration("extensions.autoCheckUpdates") && provider._sidebarReady && provider._webviewView?.visible)
                provider._extensionUpdates.refresh().catch(console.error);
            if (event.affectsConfiguration("editor.mouseWheelZoom")) broadcastWebviewSettings(provider, vscode);
            if (["gdbPath", "armToolchainPath", "armToolchainPrefix", "objdumpPath"].some(
                key => event.affectsConfiguration("emberprobe." + key)
            )) provider.debugLaunch.scheduleGdbWarmup();
            if (event.affectsConfiguration("emberprobe.experimental.externalGdb")) provider.debugLaunch.externalSettingsChanged().catch(console.error);
            const backendKeys = provider._backendRegistry
                ? provider._backendRegistry.allSettingKeys().filter(key => key !== "samplingAdapterSpeedKhz")
                : [
                      "backend",
                      "openocdPath",
                      "transport",
                      "adapterSpeedKhz",
                      "cmsisDapQuirk",
                      "dapPowerDownOnExit",
                      "openocdFlashPreset",
                      "xrdap.spec"
                  ];
            const connectionChanged = backendKeys.some(key => event.affectsConfiguration("emberprobe." + key));
            const samplingSpeedChanged = event.affectsConfiguration("emberprobe.samplingAdapterSpeedKhz");
            if (connectionChanged || samplingSpeedChanged) provider.connectionConfigurationChanged(samplingSpeedChanged, !connectionChanged);
            const backendChanged = event.affectsConfiguration("emberprobe.backend");
            if (backendChanged) {
                provider._samplingConfiguration.currentGeneration();
                if (!usesOpenOcdEnv()) {
                    provider._openOcdStatusService?.suppress?.();
                } else {
                    provider.refreshOpenOcdStatus(false);
                }
                provider._postPeripheralDebugStatus();
                provider._sampling.broadcastSamplingSpeedState();
                provider.samplingFrequencyConfigurationChanged();
            } else if (connectionChanged || samplingSpeedChanged) {
                provider._postProbeOperationStatus();
            }
            if (event.affectsConfiguration("emberprobe.sampleFrequencyHz")) provider.samplingFrequencyConfigurationChanged();
            if (event.affectsConfiguration("emberprobe.samplingArchiveMaxMiB")) provider.samplingArchiveConfigurationChanged();
            if (event.affectsConfiguration("emberprobe.rtt")) provider.rttConfigurationChanged();
            if (["cubemxPath", "cubemx2Path"].some(key => event.affectsConfiguration("emberprobe." + key))) provider.refreshCubeMxStatus().catch(console.error);
            if (event.affectsConfiguration("emberprobe.trustedExternalFlash"))
                provider._deploymentController?.refresh().catch(console.error);
            if (event.affectsConfiguration("emberprobe.openocdPath")) {
                openocdChecker.resetCache();
                if (usesOpenOcdEnv()) provider.refreshOpenOcdStatus(true);
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(async () => {
            await provider.stopAgentBridge().catch(() => {});
            provider._syncAgentBridge().catch(console.error);
            provider.legacySkillsCleanup().refresh().catch(console.error);
            provider._deploymentController?.refresh().catch(console.error);
            provider.mcpConfigurationChanged();
        }),
        vscode.workspace.onDidGrantWorkspaceTrust(() => {
            provider.debugLaunch.scheduleGdbWarmup();
            provider._syncAgentBridge().catch(console.error);
            provider.legacySkillsCleanup().refresh().catch(console.error);
            provider._deploymentController?.refresh().catch(console.error);
            provider.mcpConfigurationChanged();
        }),
        {
            dispose: () => {
                provider.shutdown().catch(() => {});
            }
        },
        vscode.debug.registerDebugConfigurationProvider("emberprobe", {
            async resolveDebugConfigurationWithSubstitutedVariables(folder, config) {
                if (!vscode.workspace.isTrusted) throw new Error("Debugging requires a trusted workspace");
                let resolved = config;
                if (!provider.debugLaunch.matchesManagedSession({ configuration: config })) {
                    const validated = validateDebugConfiguration(config, folder);
                    resolved = validated.servertype === "external"
                        ? await provider.debugLaunch.prepareExternal(folder, validated)
                        : await provider.commandHandlers["mcu-vscode.debug"](folder.uri, validated);
                }
                // The adapter reports its errors in the language chosen in the sidebar.
                if (resolved && typeof resolved === "object") resolved.__emberprobeLanguage = provider.language;
                return resolved || undefined;
            }
        }),
        vscode.debug.registerDebugAdapterDescriptorFactory("emberprobe", {
            createDebugAdapterDescriptor: (session, executable) => provider.debugLaunch.adapterDescriptor(session, executable)
        }),
        vscode.debug.registerDebugAdapterTrackerFactory("emberprobe", {
            createDebugAdapterTracker(session) {
                provider.debugLaunch.handleSessionStart(session);
                return {
                    onWillReceiveMessage: message => {
                        replFocus.handleRequest(session, message);
                        provider.debugLaunch.handleAdapterRequest(session, message);
                    },
                    onDidSendMessage: message => {
                        replFocus.handleMessage(session, message);
                        provider.debugLaunch.handleAdapterMessage(session, message);
                    },
                    onError: error => console.error("Debug adapter error:", error),
                    onExit: () => {
                        replFocus.sessionEnded(session);
                        return provider.debugLaunch.handleAdapterExit(session)?.catch(error => {
                            console.error("Unable to clean up after debug adapter exit:", error);
                        });
                    }
                };
            }
        }),
        replFocus,
        vscode.window.onDidChangeActiveTextEditor(() => replFocus.editorActivity("reveal")),
        vscode.window.onDidChangeTextEditorSelection(event => {
            replFocus.editorActivity(userSelection.includes(event.kind) ? "user" : "reveal");
        }),
        vscode.debug.onDidStartDebugSession(session => provider.debugLaunch.handleSessionStart(session)),
        vscode.debug.onDidTerminateDebugSession(session => provider.debugLaunch.handleSessionTerminate(session).catch(error => {
            console.error("Unable to restore EmberProbe sampling after debugging:", error);
        }))
    ];
    context.subscriptions.push(...subscriptions);
    if (vscode.window.onDidChangeWindowState) context.subscriptions.push(
        vscode.window.onDidChangeWindowState(state => {
            if (state.focused) provider.updateView().catch(console.error);
        })
    );

    if (!usesOpenOcdEnv()) provider._openOcdStatusService?.suppress?.();
    else provider.refreshOpenOcdStatus(false);
    provider.debugLaunch.scheduleGdbWarmup();
    provider.refreshCubeMxStatus().catch(console.error);
    provider._syncAgentBridge().catch(console.error);
    provider.legacySkillsCleanup().refresh().catch(console.error);
    // Hosts with the MCP API register a server definition provider; older hosts skip it quietly, and external clients
    // can still use the launcher.
    const mcpRegistered = provider.activateMcp();
    if (process.env.EMBERPROBE_E2E === "1") {
        return { debugTestProvider: provider, mcpRegistered, viewState: () => provider.viewState() };
    }
}

async function deactivate() {
    const provider = activeProvider;
    activeProvider = null;
    if (provider) {
        await provider.shutdown();
    }
}
