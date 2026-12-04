"use strict";

const { clampSamplingIntervalMs } = require("../samplingFrequency");
const { serializeError, toUiError } = require("./errorEnvelope");
const { backendError } = require("../backends/contract");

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
            (controller._drainingSession === session || (!controller.closing && !session.stopped)) &&
            !session.connectionFailed
        );
    };
    return {
        onConnectionConfirmed: () => {
            const session = getSession();
            if (!isCurrent() || controller.closing || session.options?.samplingBackend === "probe-rs") return;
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
            if (session.options?.samplingBackend === "probe-rs" && !controller.running) {
                session.startupDisconnect ??= err;
                return;
            }
            controller.lastDisconnect = serializeError(err);
            const stopped = controller.stop({ discardPending: true });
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
 *   skipBackends?: string[],
 *   overlayFallbackFailed?: boolean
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
    let session = null;
    const handlers = createSessionHandlers(controller, () => session, startingLease);

    if (router) {
        const context = {
            host: controller.host,
            activeItems,
            interactive,
            skipBackends,
            allowOverlay: !controller.host._rtt?.switchingSamplingHost
        };
        const resolved = router.requireOperation("sampling", context);
        const retryWithoutOverlay = () =>
            startStandaloneSamplingSession(controller, {
                ...params,
                skipBackends: [...skipBackends, resolved.backend.id],
                overlayFallbackFailed: true
            });
        const CANCELLED = Symbol("cancelled");
        let prepared;
        try {
            prepared = await resolved.facet.prepareOptions({
                host: controller.host,
                probe: debuggerCfg,
                target: mcuCore,
                activeItems,
                intervalMs: intervalMs ?? controller.intervalMs,
                fallbackIntervalMs: controller.intervalMs,
                interactive,
                adaptiveAdapterSpeed: "sampling",
                assertActive: () => {
                    if (isCancelled()) throw CANCELLED;
                }
            });
        } catch (error) {
            if (error === CANCELLED) return null;
            if (
                resolved.isOverlay &&
                resolved.fallbackBackend &&
                router.isFallbackSamplingError(resolved.backend.id, error)
            ) {
                return retryWithoutOverlay();
            }
            throw error;
        }
        if (isCancelled()) return null;
        router.assertOperationCurrent(resolved, "sampling", context);
        controller.exitUnconfirmed = false;
        session = resolved.facet.createSession(
            {
                ...prepared,
                ...(overlayFallbackFailed ? { overlayFallbackFailed: true } : {}),
                backendId: resolved.backend.id
            },
            handlers,
            controller._ManagedOpenOcdSession
        );
        controller.session = session;
        controller.clearAdaptiveSpeedMemory();
        controller.broadcastSamplingSpeedState();
        if (isCancelled()) return null;
        controller.applySamplingPlan(session, controller.activeReadPlan());
        try {
            await session.start();
            if (session.startupDisconnect) throw session.startupDisconnect;
        } catch (error) {
            if (session.startupDisconnect) throw session.startupDisconnect;
            if (
                resolved.isOverlay &&
                resolved.fallbackBackend &&
                router.isFallbackSamplingError(resolved.backend.id, error)
            ) {
                // An explicit Stop owns cancellation. Never start a second backend until the first has exited.
                if (isCancelled()) throw error;
                controller.exitUnconfirmed = true;
                await stopSamplingSession(session, true);
                controller.session = null;
                controller.exitUnconfirmed = false;
                if (!isCancelled()) return retryWithoutOverlay();
            }
            throw error;
        }
        return session;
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
    const port = await controller.host._resolveTclPort(cfg);
    if (isCancelled()) return null;
    controller.exitUnconfirmed = false;
    session = new controller._ManagedOpenOcdSession(
        {
            executable,
            isolated: true,
            transport: controller._vscode.workspace.getConfiguration("emberprobe").get("transport", "auto"),
            probe: debuggerCfg,
            target: mcuCore,
            ...connection,
            adaptiveAdapterSpeed: "sampling",
            cwd,
            port,
            intervalMs: clampSamplingIntervalMs(intervalMs ?? controller.intervalMs, controller.intervalMs)
        },
        handlers
    );
    controller.session = session;
    controller.clearAdaptiveSpeedMemory();
    controller.broadcastSamplingSpeedState();
    if (isCancelled()) return null;
    controller.applySamplingPlan(session, controller.activeReadPlan());
    await session.start();
    return session;
}

module.exports = { startStandaloneSamplingSession, createSessionHandlers, stopSamplingSession, exitUnconfirmed };
