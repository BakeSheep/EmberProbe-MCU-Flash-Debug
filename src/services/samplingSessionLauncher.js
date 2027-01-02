"use strict";

const { serializeError, toUiError } = require("./errorEnvelope");
const { backendError, normalizeSessionPolicy } = require("../backends/contract");
const { getWorkerSessionDefaults, resolveWorkerBackendId } = require("../backends/workerRegistry");

function sessionPolicyFor(session) {
    if (!session) return normalizeSessionPolicy();
    if (session.sessionPolicy) return normalizeSessionPolicy(session.sessionPolicy);
    const id = session.workerFactoryId || session.options?.backend || resolveWorkerBackendId(session.options);
    const defaults = getWorkerSessionDefaults(id).sessionPolicy;
    if (typeof session.options?.recordConnectionSuccess === "boolean") {
        return normalizeSessionPolicy({
            ...defaults,
            recordConnectionSuccess: session.options.recordConnectionSuccess
        });
    }
    return defaults;
}

function sessionRequiresElfIdentityCheck(session) {
    if (!session) return false;
    const policy = sessionPolicyFor(session);
    return policy.requiresElfIdentityCheck === true || session.capabilities?.requiresElfIdentityCheck === true;
}

function sessionElfMatches(session, elf) {
    if (!sessionRequiresElfIdentityCheck(session)) return true;
    const expectedSha = session.options?.native?.elfSha256 || session.options?.elfSha256;
    return !!elf?.sha256 && !!expectedSha && elf.sha256 === expectedSha;
}

function assertSessionElfMatches(session, elf) {
    if (!sessionElfMatches(session, elf)) {
        throw backendError("DEBUG_ELF_SESSION_MISMATCH", "Select the ELF verified by the active sampling session", {
            i18nKey: "live.nativeElfMismatch"
        });
    }
}

function sessionRequiresDynamicCanWrite(session) {
    if (!session) return false;
    const policy = sessionPolicyFor(session);
    return policy.requiresDynamicCanWrite === true || session.capabilities?.requiresDynamicCanWrite === true;
}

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
            if (!isCurrent() || controller.closing) return;
            const policy = sessionPolicyFor(session);
            if (
                policy.recordConnectionSuccess !== true ||
                session.options?.recordConnectionSuccess === false ||
                session.capabilities?.recordConnectionSuccess === false
            )
                return;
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
            const policy = sessionPolicyFor(session);
            if (policy.deferStartupDisconnect && !controller.running) {
                session.startupDisconnect ??= err;
                return;
            }
            controller.lastDisconnect = serializeError(err);
            const preserveCodes = policy.preservePendingOnDisconnectCodes || [];
            const stopped = controller.stop({ discardPending: !preserveCodes.includes(err?.code) });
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
 * selection, preflight adoption, and fallback on recoverable overlay errors).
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
 *   overlayFallback?: {
 *     fromBackendId?: string,
 *     reusedOptions?: any,
 *     extraOptions?: Record<string, any>,
 *     fallbackStatus?: any
 *   } | null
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
        sharedWithRtt = false,
        skipBackends = [],
        overlayFallbackFailed = false,
        overlayFallback = null
    } = params;
    const router = controller._router();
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
        // Preflight may have adopted an overlay. Re-resolving now would select a different route.
        router.assertGeneration?.(resolved.generation);
        await session.start();
        router.assertGeneration?.(resolved.generation);
        if (session.startupDisconnect) throw session.startupDisconnect;
        return session;
    };

    const context = {
        host: controller.host,
        activeItems,
        interactive,
        sharedWithRtt,
        skipBackends,
        allowOverlay: !sharedWithRtt && !controller.host._rtt?.switchingSamplingHost
    };
    const resolved = router.requireOperation("sampling", context);
    const retryWithoutOverlay = (failedBackend, error, preparedOptions) => {
        router.assertGeneration?.(resolved.generation);
        const fallbackContext = failedBackend?.facets?.sampling?.extractFallbackContext?.(error, preparedOptions);
        return startStandaloneSamplingSession(controller, {
            ...params,
            overlayFallback: fallbackContext || null,
            skipBackends: [...skipBackends, failedBackend.id],
            overlayFallbackFailed: true
        });
    };
    const CANCELLED = Symbol("cancelled");
    const prepareCtx = {
        host: controller.host,
        router,
        probe: debuggerCfg,
        target: mcuCore,
        activeItems,
        intervalMs: intervalMs ?? controller.intervalMs,
        fallbackIntervalMs: controller.intervalMs,
        interactive,
        sharedWithRtt,
        adaptiveAdapterSpeed: "sampling",
        assertActive: () => {
            if (isCancelled()) throw CANCELLED;
        }
    };
    let prepared;
    try {
        if (overlayFallback?.reusedOptions && typeof resolved.facet.applyFallbackContext === "function") {
            prepared = await resolved.facet.applyFallbackContext(overlayFallback, prepareCtx);
        }
        if (!prepared) {
            prepared = await resolved.facet.prepareOptions(prepareCtx);
        }
    } catch (error) {
        if (error === CANCELLED) return null;
        if (
            resolved.isOverlay &&
            resolved.fallbackBackend &&
            router.isFallbackSamplingError(resolved.backend.id, error, null)
        ) {
            return retryWithoutOverlay(resolved.backend, error, null);
        }
        throw error;
    }
    if (isCancelled()) return null;
    const assertCurrent = () => router.assertOperationCurrent(resolved, "sampling", context);
    assertCurrent();

    let activeRoute = resolved;
    let preparedOptions = {
        ...prepared,
        ...(overlayFallbackFailed ? { overlayFallbackFailed: true } : {}),
        backendId: resolved.backend.id
    };
    let fallbackStatus = overlayFallback?.fallbackStatus || null;

    if (!resolved.isOverlay && !overlayFallback && typeof router.tryAdoptPreparedSampling === "function") {
        const adopted = await router.tryAdoptPreparedSampling(resolved.backend, preparedOptions, {
            ...context,
            intervalMs: prepareCtx.intervalMs,
            assertActive: prepareCtx.assertActive
        });
        if (isCancelled()) return null;
        if (adopted?.options) {
            activeRoute = adopted;
            preparedOptions = { ...adopted.options, backendId: adopted.backend.id };
        } else if (adopted?.fallbackStatus) {
            fallbackStatus = adopted.fallbackStatus;
        }
    }

    const create = (options, handlers) =>
        activeRoute.facet.createSession(options, handlers, controller._ManagedOpenOcdSession);
    try {
        const session = await start(preparedOptions, create);
        if (session && fallbackStatus) session.overlayFallbackStatus = fallbackStatus;
        return session;
    } catch (error) {
        if (controller.session?.startupDisconnect) throw controller.session.startupDisconnect;
        if (
            controller.session &&
            activeRoute.isOverlay &&
            activeRoute.fallbackBackend &&
            router.isFallbackSamplingError(activeRoute.backend.id, error, preparedOptions)
        ) {
            // An explicit Stop owns cancellation. Never start a second backend until the first has exited.
            if (isCancelled()) throw error;
            controller.exitUnconfirmed = true;
            await stopSamplingSession(controller.session, true);
            controller.session = null;
            controller.exitUnconfirmed = false;
            if (!isCancelled()) return retryWithoutOverlay(activeRoute.backend, error, preparedOptions);
        }
        throw error;
    }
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
                    if (!controller.intent) {
                        controller.agentChart = null;
                        controller.invalidateConsumerTypes();
                    }
                    const keepIntent = !!controller.intent;
                    controller.host._rtt?.onSessionsChanged();
                    controller.host._postConsumerStatuses(
                        keepIntent && controller.host._debugBridge.hasSession
                            ? controller.host._debugBridge.status()
                            : {
                                  key: keepIntent ? "live.restoring" : "sb.stopped",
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

module.exports = {
    sessionPolicyFor,
    sessionRequiresElfIdentityCheck,
    sessionElfMatches,
    assertSessionElfMatches,
    sessionRequiresDynamicCanWrite,
    startStandaloneSamplingSession,
    stopStandaloneSampling,
    stopSamplingSession,
    exitUnconfirmed
};
