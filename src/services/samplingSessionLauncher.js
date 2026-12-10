"use strict";

const { clampSamplingIntervalMs } = require("../samplingFrequency");
const { serializeError, toUiError } = require("./errorEnvelope");
const { backendError } = require("../backends/contract");
const { isProbeRsOptions } = require("./hardwareBackend");
const {
    prepareXrDapConnection,
    selectXrDapSessionConfig,
    nativeOnlyXrDapSpec,
    canFallbackXrDap,
    xrdapFallbackStatus
} = require("../xrdapControllerHelper");

function exitUnconfirmed(cause = undefined) {
    return backendError("PROBE_EXIT_UNCONFIRMED", "Sampling session exit has not been confirmed", {
        i18nKey: "live.exitUnconfirmed",
        cause
    });
}

async function stopSamplingSession(session, discardPending) {
    let closed;
    try {
        closed =
            discardPending && session.capabilities?.drainOnStop
                ? await session.stop({ discardPending: true })
                : await session.stop();
    } catch (error) {
        throw exitUnconfirmed(error);
    }
    if (closed === false) throw exitUnconfirmed();
}

function createSessionHandlers(controller, getSession, startingLease) {
    const isCurrent = () => {
        const session = getSession();
        return (
            session &&
            controller.session === session &&
            !controller.exitUnconfirmed &&
            (controller._drainingSession === session ||
                (!controller.closing && !session.stopped && !session.connectionFailed))
        );
    };
    return {
        onConnectionConfirmed: () => {
            const session = getSession();
            if (!isCurrent() || controller.closing || isProbeRsOptions(session.options)) return;
            if (!startingLease.released || controller.running)
                void controller.host._probeConnectionService.recordSuccess(session.options);
        },
        onSample: (samples, t, consumers) => {
            if (isCurrent()) controller.handleRawSamples(samples, t, consumers);
        },
        onSampleFrames: (frames, consumers) => {
            if (isCurrent()) controller.handleRawSampleFrames(frames, consumers);
        },
        onSampleGap: (gap) => {
            if (isCurrent()) controller.handleSampleGap(gap);
        },
        onStatus: (msg) => {
            const session = getSession();
            if (session && controller.session === session && !controller.closing && !controller.exitUnconfirmed)
                controller.host._postConsumerStatuses(msg);
        },
        onError: (msg) => {
            const session = getSession();
            if (session && controller.session === session)
                controller.host._postLive({ type: "liveError", ...toUiError(msg) });
        },
        onDisconnect: (err) => {
            const session = getSession();
            if (!session || controller.session !== session) return;
            if (isProbeRsOptions(session.options) && !controller.running) {
                session.startupDisconnect ??= err;
                return;
            }
            controller.lastDisconnect = serializeError(err);
            const stopped = controller.stop({ discardPending: err?.code !== "XRDAP_SAMPLING_STOPPED" });
            const stoppedGeneration = controller._startGeneration;
            void Promise.resolve(stopped)
                .then(() => {
                    if (controller.session || stoppedGeneration !== controller._startGeneration) return;
                    controller.host._postConsumerStatuses(
                        {
                            key: err?.i18nKey || "live.connectionClosed",
                            params: err?.i18nParams,
                            diagnostic: serializeError(err),
                            source: "none",
                            connectionState: "disconnected"
                        },
                        true
                    );
                })
                .catch(() => {});
        }
    };
}

async function startOpenOcdSampling(controller, prepared, params, start, assertCurrent, isCancelled) {
    const cfg = controller._vscode.workspace.getConfiguration("emberprobe");
    const skipXrDap =
        params.sharedWithRtt ||
        params.skipBackends?.includes("xrdap") ||
        !!params.xrdapFallbackReason ||
        !!params.xrdapFallbackError;
    let connection = params.preparedOpenOcdConnection || prepared;
    let selection = null;
    let failure = params.xrdapFallbackError || null;
    if (!skipXrDap) {
        connection = await prepareXrDapConnection(connection, cfg, controller.host._probeConnectionService.runOpenOcd);
        if (isCancelled()) return null;
        assertCurrent();
        selection = selectXrDapSessionConfig({
            controller,
            cfg,
            connection,
            activeItems: controller.activeReadPlan(),
            intervalMs: params.intervalMs ?? controller.intervalMs
        });
        const xr = selection?.config;
        if (!xr && nativeOnlyXrDapSpec(connection, cfg))
            throw backendError(
                "XRDAP_OPENOCD_UNAVAILABLE",
                "The XR-DAP endpoint requires a matching OpenOCD interface",
                {
                    details: selection?.reason ? { reason: selection.reason } : undefined
                }
            );
        if (xr) {
            try {
                return await start({ ...xr, backendId: "xrdap" });
            } catch (error) {
                if (isCancelled() || !canFallbackXrDap(xr, error)) throw error;
                controller.exitUnconfirmed = true;
                await stopSamplingSession(controller.session, true);
                controller.session = null;
                controller.exitUnconfirmed = false;
                if (isCancelled()) return null;
                assertCurrent();
                failure = error;
            }
        }
    }
    const port = connection.port ?? (await controller.host._resolveTclPort(cfg));
    if (isCancelled()) return null;
    assertCurrent();
    const session = await start({
        ...connection,
        backendId: "openocd",
        port,
        ...(failure && connection.selectionIdentity?.kind === "usb"
            ? { adapterSerial: connection.selectionIdentity.serial }
            : {}),
        xrdapStartFailed: !!failure
    });
    if (session)
        session.xrdapFallbackStatus = xrdapFallbackStatus(selection?.reason || params.xrdapFallbackReason, failure);
    return session;
}

/**
 * Starts a standalone sampling session via the active BackendRouter (including automatic overlay
 * selection and fallback on recoverable overlay errors), or falls back directly to OpenOCD when a
 * unit test constructs LiveWatchController without a BackendRouter.
 * @param {any} controller
 * @param {{
 *   activeItems: any[],
 *   intervalMs?: number,
 *   interactive: boolean,
 *   generation: number,
 *   startingLease: any,
 *   debuggerCfg?: string | null,
 *   mcuCore?: string | null,
 *   sharedWithRtt?: boolean,
 *   skipBackends?: string[],
 *   overlayFallbackFailed?: boolean,
 *   preparedOpenOcdConnection?: any,
 *   xrdapFallbackReason?: string | null,
 *   xrdapFallbackError?: any
 * }} params
 */
async function startStandaloneSamplingSession(controller, params) {
    const {
        activeItems,
        intervalMs,
        interactive,
        generation,
        startingLease,
        debuggerCfg,
        mcuCore,
        skipBackends = [],
        overlayFallbackFailed = false
    } = params;
    const router = controller.host._backendRouter;
    const isCancelled = () => startingLease.released || generation !== controller._startGeneration;
    const start = async (options, create) => {
        let session = null;
        const handlers = createSessionHandlers(controller, () => session, startingLease);
        controller.exitUnconfirmed = false;
        session = create(options, handlers);
        controller.session = session;
        controller.host._historyFeed?.resetSessionTimestamps?.();
        controller.clearAdaptiveSpeedMemory();
        controller.broadcastSamplingSpeedState();
        if (isCancelled()) return null;
        controller.applySamplingPlan(session, controller.activeReadPlan());
        await session.start();
        if (session.startupDisconnect) throw session.startupDisconnect;
        return session;
    };

    if (router) {
        const context = {
            host: controller.host,
            activeItems,
            interactive,
            skipBackends,
            allowOverlay: !controller.host._rtt?.switchingSamplingHost
        };
        const resolved = router.requireOperation("sampling", context);
        const retryWithoutOverlay = (extra = {}) =>
            startStandaloneSamplingSession(controller, {
                ...params,
                ...extra,
                skipBackends: [...skipBackends, resolved.backend.id],
                overlayFallbackFailed: true
            });
        const CANCELLED = Symbol("cancelled");
        let prepared;
        try {
            if (resolved.backend.id === "openocd" && params.preparedOpenOcdConnection) {
                prepared = params.preparedOpenOcdConnection;
            } else {
                prepared = await resolved.facet.prepareOptions({
                    host: controller.host,
                    probe: debuggerCfg,
                    target: mcuCore,
                    activeItems,
                    intervalMs: intervalMs ?? controller.intervalMs,
                    fallbackIntervalMs: controller.intervalMs,
                    interactive,
                    adaptiveAdapterSpeed: "sampling",
                    deferTclPort: resolved.backend.id === "openocd",
                    assertActive: () => {
                        if (isCancelled()) throw CANCELLED;
                    }
                });
            }
        } catch (error) {
            if (error === CANCELLED) return null;
            if (
                resolved.isOverlay &&
                resolved.fallbackBackend &&
                router.isFallbackSamplingError(resolved.backend.id, error)
            ) {
                return retryWithoutOverlay(
                    resolved.backend.id === "xrdap"
                        ? {
                              preparedOpenOcdConnection: error.xrdapConnection || null,
                              xrdapFallbackReason: error.fallbackReason || error.details?.reason || null
                          }
                        : {}
                );
            }
            throw error;
        }
        if (isCancelled()) return null;
        const assertCurrent = () => router.assertOperationCurrent(resolved, "sampling", context);
        assertCurrent();
        const create = (options, handlers) =>
            resolved.facet.createSession(options, handlers, controller._ManagedOpenOcdSession);
        const preparedOptions = {
            ...prepared,
            ...(overlayFallbackFailed ? { overlayFallbackFailed: true } : {}),
            backendId: resolved.backend.id
        };
        try {
            if (resolved.backend.id === "openocd")
                return await startOpenOcdSampling(
                    controller,
                    preparedOptions,
                    params,
                    (options) => start(options, create),
                    assertCurrent,
                    isCancelled
                );
            return await start(preparedOptions, create);
        } catch (error) {
            if (controller.session?.startupDisconnect) throw controller.session.startupDisconnect;
            if (resolved.backend.id === "xrdap" && error && typeof error === "object") {
                error.xrdapOptions = preparedOptions;
            }
            if (
                controller.session &&
                resolved.isOverlay &&
                resolved.fallbackBackend &&
                router.isFallbackSamplingError(resolved.backend.id, error)
            ) {
                // An explicit Stop owns cancellation. Never start a second backend until the first has exited.
                if (isCancelled()) throw error;
                controller.exitUnconfirmed = true;
                await stopSamplingSession(controller.session, true);
                controller.session = null;
                controller.exitUnconfirmed = false;
                if (!isCancelled())
                    return retryWithoutOverlay(resolved.backend.id === "xrdap" ? { xrdapFallbackError: error } : {});
            }
            throw error;
        }
    }

    const cfg = controller._vscode.workspace.getConfiguration("emberprobe");
    const executable = await controller.host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
    if (isCancelled()) return null;
    if (!executable) throw Object.assign(new Error(controller.host._t("live.notReady")), { i18nKey: "live.notReady" });
    const { cwd } = controller.host._commandContext();
    const connection = await controller.host._probeConnectionService.prepare(
        { executable, probe: debuggerCfg, target: mcuCore, sampling: true },
        interactive
    );
    if (isCancelled()) return null;
    return startOpenOcdSampling(
        controller,
        {
            executable,
            isolated: true,
            transport: controller._vscode.workspace.getConfiguration("emberprobe").get("transport", "auto"),
            probe: debuggerCfg,
            target: mcuCore,
            ...connection,
            adaptiveAdapterSpeed: "sampling",
            cwd,
            intervalMs: clampSamplingIntervalMs(intervalMs ?? controller.intervalMs, controller.intervalMs)
        },
        params,
        (options) => start(options, (options, handlers) => new controller._ManagedOpenOcdSession(options, handlers)),
        () => {},
        isCancelled
    );
}

function stopStandaloneSampling(controller, options = {}) {
    controller._startGeneration = (controller._startGeneration || 0) + 1;
    if (options.discardPending) {
        controller._drainingSession = null;
        for (const entry of controller.host._livePanels?.values() || []) {
            entry._pendingScalars = [];
            entry._pendingComposites = [];
        }
        controller.flushSidebarSamples(true);
    } else if (
        !controller.stopPromise &&
        controller.running &&
        !controller.exitUnconfirmed &&
        controller.session?.capabilities?.drainOnStop
    ) {
        controller._drainingSession = controller.session;
    }
    const preserveIntent = !!options.preserveIntent;
    if (!preserveIntent) {
        controller.intent = false;
        controller.host._debugBridge.setIntent(false);
        controller.host.debugLaunch.managedServer?.setSamplingEnabled(false);
    }
    const finishDelivery = () => {
        controller._drainingSession = null;
        controller.consumers.clear();
        if (!controller.intent) {
            controller.agentChart = null;
            controller.invalidateConsumerTypes();
        }
        controller._flushPendingWebviewSamples();
    };
    if (controller.stopPromise) return controller.stopPromise;
    const draining = !!controller._drainingSession;
    if (!draining) finishDelivery();
    controller.captureAdaptiveSpeed(controller.session);
    if (!draining) controller.session?.setSamplingEnabled?.(false);
    controller.closing = !!(controller._startPromise || controller.session);
    controller.host._postConsumerStatuses(
        preserveIntent && controller.host._debugBridge.hasSession
            ? controller.host._debugBridge.status()
            : {
                  key: controller.closing ? "live.disconnecting" : preserveIntent ? "live.restoring" : "sb.stopped"
              }
    );
    const pending = controller._startPromise;
    if (!pending && !controller.session) {
        if (!controller.intent) {
            controller._clearStoppedConsumers();
            controller.host._historyFeed?.resetSessionTimestamps?.();
        }
        controller._startLease?.release();
        controller._lease?.release();
        Promise.resolve(controller.host._historyFeed.flushPending()).catch((error) =>
            controller.host._postLive?.({ type: "liveError", ...toUiError(error) })
        );
        return null;
    }
    controller.stopPromise = Promise.resolve()
        .then(async () => {
            if (pending) await pending.catch(() => {});
            const session = controller.session;
            let exitError;
            try {
                if (session)
                    await stopSamplingSession(
                        session,
                        options.discardPending || (draining && !controller._drainingSession)
                    );
            } catch (error) {
                controller.exitUnconfirmed = true;
                controller.host._postConsumerStatuses(
                    { key: "live.exitUnconfirmed", diagnostic: serializeError(error) },
                    true
                );
                exitError = error;
            }
            try {
                if (draining) finishDelivery();
                await Promise.all([
                    controller.host._historyFeed.flushPending(),
                    draining ? controller.host._samplingArchive?.flush?.() : undefined
                ]);
            } catch (error) {
                throw exitError || error;
            } finally {
                if (!exitError) {
                    if (controller.session === session) controller.session = null;
                    controller.host._historyFeed?.resetSessionTimestamps?.();
                    controller.exitUnconfirmed = false;
                    controller._startLease?.release();
                    controller._lease?.release();
                    controller.closing = false;
                    controller.captureAdaptiveSpeed(session);
                    controller.host._rtt?.onSessionsChanged();
                    controller.host._postConsumerStatuses(
                        preserveIntent && controller.host._debugBridge.hasSession
                            ? controller.host._debugBridge.status()
                            : {
                                  key: preserveIntent ? "live.restoring" : "sb.stopped",
                                  source: "none",
                                  connectionState: "disconnected"
                              }
                    );
                }
            }
            if (exitError) throw exitError;
            return true;
        })
        .finally(() => {
            controller._drainingSession = null;
            controller.closing = false;
            controller.stopPromise = null;
            controller.host._postProbeOperationStatus();
        });
    controller.stopPromise.catch((error) => controller.host._postLive?.({ type: "liveError", ...toUiError(error) }));
    return controller.stopPromise;
}

module.exports = { startStandaloneSamplingSession, stopStandaloneSampling, stopSamplingSession, exitUnconfirmed };
