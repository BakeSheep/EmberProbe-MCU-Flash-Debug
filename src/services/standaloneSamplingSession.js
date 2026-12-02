"use strict";

const { serializeError, toUiError } = require("./errorEnvelope");

function createStandaloneSamplingSession(controller, options, startingLease) {
    const host = controller.host;
    const acceptsSamples = () =>
        controller.session === session &&
        !controller.exitUnconfirmed &&
        ((!controller.closing && !session.stopped && !session.connectionFailed) ||
            controller._drainingSession === session);
    const session = new controller._ManagedOpenOcdSession(options, {
        onConnectionConfirmed: () => {
            if (controller.session === session && (!startingLease.released || controller.running))
                void host._probeConnectionService.recordSuccess(session.options);
        },
        onSample: (samples, t, consumers) => {
            if (acceptsSamples()) controller.handleRawSamples(samples, t, consumers);
        },
        onSampleFrames: (frames, consumers) => {
            if (acceptsSamples()) controller.handleRawSampleFrames(frames, consumers);
        },
        onSampleGap: (gap) => {
            if (acceptsSamples()) controller.handleSampleGap(gap);
        },
        onStatus: (msg) => {
            if (controller.session === session && !controller.closing && !controller.exitUnconfirmed)
                host._postConsumerStatuses(msg);
        },
        onError: (msg) => {
            if (controller.session === session) host._postLive({ type: "liveError", ...toUiError(msg) });
        },
        onDisconnect: (err) => {
            if (controller.session !== session) return;
            controller.lastDisconnect = serializeError(err);
            const stopped = controller.stop({ discardPending: err?.code !== "XRDAP_SAMPLING_STOPPED" });
            const stoppedGeneration = controller._startGeneration;
            void Promise.resolve(stopped)
                .then(() => {
                    if (controller.session || stoppedGeneration !== controller._startGeneration) return;
                    host._postConsumerStatuses(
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
    });
    controller.session = session;
    controller.clearAdaptiveSpeedMemory();
    controller.broadcastSamplingSpeedState();
    return session;
}

module.exports = { createStandaloneSamplingSession };
