"use strict";
const { frontendConfiguration } = require("./frontendSettings");
const { isSupportedDebugSession } = require("./debugConfiguration");
const { cleanWindowsPath } = require("../validation");
const { CACHE_KEYS } = require("../cacheKeys");
const { COMMAND_FAILURE_TITLES } = require("./noticeService");
const { toUiError } = require("./errorEnvelope");
const { isBuildBeforeFlashEnabled, isBuildRunning, makeBuildSettings, runPreFlashBuild } = require("./preFlashBuild");
const { ACTIVE_PROFILE_KEY } = require("./deploymentController");

function checkDownloadBusy(host, notify, warn) {
    // A second click while flashing must not replace the running download's progress.
    if (host._downloadRunning) {
        host._notices.notify("flash", "download-busy", { level: "warning", key: "msg.downloadBusy" });
        return true;
    }
    if (
        host.debugLaunch.starting ||
        host._debugBridge.hasAnySession ||
        isSupportedDebugSession(host.debugLaunch.liveSession())
    ) {
        warn("msg.debugBusyForDownload");
        return true;
    }
    if (host._agentOps.readRunning) {
        warn("msg.agentReadBusy");
        return true;
    }
    if (host._chipInfoRunning) {
        warn("msg.chipBusyForDownload");
        return true;
    }
    if (host._sampling.starting) {
        warn("msg.liveBusyForDownload");
        return true;
    }
    return false;
}

// A build may replace the bytes at the selected path. It must not redirect the download.
function buildSelection(host, vscode) {
    const state = host._context.workspaceState;
    const config = frontendConfiguration(vscode);
    const router = host._backendRouter;
    const fallback = router ? null : host._samplingConfiguration;
    const active = router?.activeBackend?.();
    const settingKeys = router?.registry?.allSettingKeys?.() || [];
    const registeredSettings = settingKeys.length
        ? settingKeys.map((key) => [key, config.get(key, "")])
        : [
              ["probeRsChip", config.get("probeRsChip", "")],
              ["probeRsTargetDescription", config.get("probeRsTargetDescription", "")]
          ];
    const backendSelection = router?.registry?.list
        ? router.registry
              .list()
              .filter((backend) => typeof backend.selectionFingerprint === "function")
              .map((backend) => [backend.id, backend.selectionFingerprint()])
        : state.get(CACHE_KEYS.nearDapSelection);
    return JSON.stringify([
        state.get(CACHE_KEYS.elfPath),
        makeBuildSettings(vscode, cleanWindowsPath(state.get(CACHE_KEYS.elfPath) || "")),
        state.get(CACHE_KEYS.mcuCore),
        state.get(CACHE_KEYS.debugger),
        backendSelection,
        state.get(ACTIVE_PROFILE_KEY),
        host._probeConnectionService?.getSuccessfulConnection?.(),
        config.get("probeSerial", ""),
        registeredSettings,
        router ? router.currentGeneration?.() : fallback?.currentGeneration?.(),
        active?.id || fallback?.status?.()?.backend
    ]);
}

// The sidebar's program command: stops sampling, programs the selected ELF (or active deployment profile)
// through FlashService while holding the download lease, then refreshes the ELF bindings and resumes
// sampling that was running. host is the MainViewProvider.
async function runDownload(host, vscode, resource) {
    const cmd = "mcu-vscode.download";
    const notify = (notice) => host._notices.notify("flash", cmd, notice);
    const warn = (key, params) => {
        notify({ level: "warning", key, params });
        return false;
    };
    const fail = (error, detail = "", titleKey = /** @type {string} */ (COMMAND_FAILURE_TITLES[cmd])) => {
        console.error("Programming failed:", error.message);
        notify({ level: "error", titleKey, error, detail });
        throw error;
    };
    const router = host._backendRouter;
    let flashResolved;
    try {
        if (router) flashResolved = router.requireOperation("flash");
        else host._samplingConfiguration?.assertAvailable("flash");
    } catch (error) {
        return fail(error);
    }
    if (isBuildRunning(host)) {
        host._notices.notify("flash", "download-busy", { level: "warning", key: "flash.buildBusy" });
        return false;
    }
    if (checkDownloadBusy(host, notify, warn)) return false;

    // Cheap static deployment preflight BEFORE pre-flash build, so config errors or untrusted
    // external loaders fail fast instead of wasting a full compile cycle.
    let deploymentPreflight = null;
    if (host._deploymentController) {
        try {
            deploymentPreflight = await host._deploymentController.preflightForFlash(flashResolved?.facet, resource);
        } catch (error) {
            return fail(error);
        }
        if (deploymentPreflight?.cancelled) return null;
    }

    const build = isBuildBeforeFlashEnabled(vscode);
    const selection = build ? buildSelection(host, vscode) : null;
    const assertSelection = () => {
        if (flashResolved) router.assertOperationCurrent(flashResolved, "flash");
        else host._samplingConfiguration?.assertAvailable("flash");
        // A single-ELF download must not outlive a switch to pending or active deployment.
        if (
            (!deploymentPreflight &&
                host._deploymentController &&
                host._context.workspaceState.get(ACTIVE_PROFILE_KEY)) ||
            (build && selection !== buildSelection(host, vscode))
        )
            throw Object.assign(new Error(host._t("flash.selectionChanged")), {
                code: "PROBE_CONFIGURATION_CHANGED",
                i18nKey: "flash.selectionChanged"
            });
    };
    if (build) {
        const elfPath = host._context.workspaceState.get(CACHE_KEYS.elfPath);
        const cleanElfPath = elfPath ? cleanWindowsPath(elfPath) : "";
        notify({ level: "info", busy: true, key: "flash.building" });
        try {
            await runPreFlashBuild({ host, vscode, elfPath: cleanElfPath });
        } catch (error) {
            host._notices.clear("flash", "download-busy");
            return fail(error, "", "notice.buildFailed");
        }
        try {
            assertSelection();
        } catch (error) {
            return fail(error);
        }
        if (checkDownloadBusy(host, notify, warn)) return false;
    }

    // Build exact post-build deployment plan, resolve probe/target identity, and run tiered confirmation.
    let deployment = null;
    if (deploymentPreflight && host._deploymentController) {
        try {
            deployment = await host._deploymentController.prepareFlashDeployment(
                deploymentPreflight,
                flashResolved?.facet
            );
        } catch (error) {
            return fail(error);
        }
        if (!deployment) return null;
    }

    const backend = flashResolved?.backend.id || host._samplingConfiguration?.status?.()?.backend || "openocd";
    const config = frontendConfiguration(vscode);
    // Refuse before RTT and live watch are interrupted: a download that cannot reserve the probe changes nothing.
    try {
        host._probeCoordinator.assertAvailable("download", ["rtt", "liveWatch"]);
        // Check local prerequisites before stopping sampling, yielding RTT or reporting progress.
        if (deployment || host._context.workspaceState.get(CACHE_KEYS.elfPath))
            flashResolved?.facet?.assertDownloadReady?.();
    } catch (error) {
        if (error?.code === "PROBE_BUSY") return warn("msg.probeBusyForDownload");
        if (error?.code === "PROBE_SELECTION_REQUIRED") host._connectedProbes.reveal();
        return fail(error);
    }
    host._notices.clear("flash", "download-busy");
    host._notices.clear("flash", "download-refresh");
    // Keep the live lease until process exit, then synchronously reserve download.
    const resumeSampling = !!host._sampling.intent && !!(host._sampling.running || host._sampling.session);
    // RTT detaches first so flashing can take the probe; it re-attaches with a freshly resolved control block once
    // this command finishes and a session is available again.
    const rttYielded = host._rtt?.yieldForRestart("download");
    if (rttYielded) await rttYielded;
    const liveStopped =
        host._sampling.running || host._sampling.session
            ? host._sampling.stop(resumeSampling ? { preserveIntent: true } : undefined)
            : null;
    if (liveStopped) await liveStopped;
    const downloadLease = host._probeCoordinator.acquire("download");
    host._downloadLease = downloadLease;
    let downloaded = false;
    // OpenOCD progress lines, kept for the failure's diagnostic panel.
    const progressLog = [];
    const onProgress = (event) => {
        const text = event.key ? host._t(event.key, event.params) : event.message || "";
        if (text) progressLog.push(text);
        if (progressLog.length > 12) progressLog.shift();
        // Errors along the way end in the failure notice; the box shows the current step.
        if (event.level !== "error" && text)
            notify({ level: "info", busy: true, key: event.key, params: event.params, message: text });
    };
    try {
        assertSelection();
        const elfPath = host._context.workspaceState.get(CACHE_KEYS.elfPath);
        const cleanElfPath = elfPath ? cleanWindowsPath(elfPath) : "";
        const { cwd } = host._commandContext(resource);
        const assertActive = () => {
            assertSelection();
            deployment?.assertCurrent?.();
            if (downloadLease.released || host._debugBridge.hasAnySession)
                throw Object.assign(new Error("The debug probe is busy"), { code: "PROBE_BUSY" });
            if (!deployment && host._context.workspaceState.get(CACHE_KEYS.elfPath) !== elfPath)
                throw Object.assign(new Error("The selected ELF changed"), {
                    code: "PROBE_CONFIGURATION_CHANGED"
                });
        };
        if (flashResolved) {
            if (typeof flashResolved.facet.prepareDownload === "function") {
                const prepared = await flashResolved.facet.prepareDownload({
                    elfPath: cleanElfPath,
                    cwd,
                    config,
                    deployment,
                    assertActive,
                    assertOperationCurrent: () => router.assertOperationCurrent(flashResolved, "flash")
                });
                if (prepared?.warnKey) return warn(prepared.warnKey);
                assertActive();
                await flashResolved.facet.download(prepared.options, onProgress);
                await prepared.onComplete?.();
            } else {
                if (!elfPath && !deployment) return warn("msg.configIncomplete");
                await flashResolved.facet.download(
                    {
                        backend: flashResolved.backend.id,
                        elf: cleanElfPath,
                        cwd,
                        ...(deployment ? { deployment } : {}),
                        onDownloaded: (image) =>
                            deployment
                                ? host._firmwareRecord.recordDeployment({
                                      plan: deployment.plan,
                                      connection: image.connection
                                  })
                                : host._firmwareRecord.record(image),
                        assertActive
                    },
                    onProgress
                );
                await deployment?.onSuccess?.();
            }
            downloaded = true;
            notify({ level: "success", key: "msg.downloadSuccess" });
            return true;
        }
        if (host._flashService?.native?.supportsDownload?.({ backend })) {
            if (!elfPath && !deployment) return warn("msg.configIncomplete");
            await host._flashService.download(
                vscode,
                {
                    backend,
                    elf: cleanElfPath,
                    cwd,
                    ...(deployment ? { deployment } : {}),
                    onDownloaded: (image) =>
                        deployment
                            ? host._firmwareRecord.recordDeployment({
                                  plan: deployment.plan,
                                  connection: image.connection
                              })
                            : host._firmwareRecord.record(image),
                    assertActive
                },
                onProgress
            );
            await deployment?.onSuccess?.();
            downloaded = true;
            notify({ level: "success", key: "msg.downloadSuccess" });
            return true;
        }
        const configuredExecutable = frontendConfiguration(vscode).get("openocdPath", "openocd");
        const executable = await host._resolveOpenOcdPath(configuredExecutable);
        if (!executable) return warn("notice.openocdRequired");
        const debuggerCfg =
            deployment?.identity?.probe ||
            host._context.workspaceState.get(CACHE_KEYS.debugger) ||
            (await host._probeConnectionService.resolveProbe());
        const mcuCore = deployment?.identity?.script || host._context.workspaceState.get(CACHE_KEYS.mcuCore);
        if ((!elfPath && !deployment) || !debuggerCfg || !mcuCore) return warn("msg.configIncomplete");
        let connection;
        const downloadOptions = {
            executable,
            backend,
            elf: cleanElfPath,
            transport: config.get("transport", "auto"),
            probe: debuggerCfg,
            target: mcuCore,
            ...(deployment ? { deployment } : {}),
            prepare: async () => {
                connection = await host._probeConnectionService.prepare(
                    { executable, probe: debuggerCfg, target: mcuCore },
                    !deployment?.identity?.probeSerial
                );
                return connection;
            },
            onDownloaded: (image) => {
                const conn = image.connection || { ...connection, probe: debuggerCfg, target: mcuCore };
                return deployment
                    ? host._firmwareRecord.recordDeployment({ plan: deployment.plan, connection: conn })
                    : host._firmwareRecord.record({ ...image, connection: conn });
            },
            assertActive,
            cwd
        };
        await host._flashService.download(vscode, downloadOptions, onProgress);
        if (connection && !host._downloadLease?.released) await host._probeConnectionService.recordSuccess(connection);
        await deployment?.onSuccess?.();
        downloaded = true;
        notify({ level: "success", key: "msg.downloadSuccess" });
        return true;
    } catch (error) {
        return fail(error, progressLog.join("\n"));
    } finally {
        let refreshed = false;
        try {
            if (downloaded) {
                await host._elfView.refreshBindings();
                refreshed = true;
            }
        } catch (error) {
            host._postLive({ type: "liveError", ...toUiError(error) });
            host._notices.notify("flash", "download-refresh", {
                level: "warning",
                key: "msg.downloadRefreshFailed",
                params: { error: error.message }
            });
        } finally {
            downloadLease.release();
        }
        if (resumeSampling && refreshed) {
            try {
                await host._sampling.start(undefined, host._sampling.intervalMs, "refresh");
            } catch (error) {
                host._notices.notify("flash", "download-refresh", {
                    level: "warning",
                    key: "msg.downloadSamplingFailed",
                    params: { error: error.message }
                });
            }
        } else if (resumeSampling && !host._sampling.running && !host._sampling.session && host._sampling.intent) {
            host._sampling.intent = false;
            host._samplingCoordinator?.setDebugIntent?.(host._debugBridge, false);
            host._postConsumerStatuses?.({ key: "sb.stopped", source: "none", connectionState: "disconnected" });
        }
        host._rtt?.onSessionsChanged();
    }
}

module.exports = { runDownload };
