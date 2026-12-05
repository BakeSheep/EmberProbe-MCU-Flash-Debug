"use strict";

const { XrDapSamplingSession } = require("../xrdapSession");
const {
    prepareXrDapConnection,
    xrDapSessionConfig,
    nativeOnlyXrDapSpec,
    canFallbackXrDap
} = require("../xrdapControllerHelper");
const { reportTargetIdentity, reportTargetMismatch } = require("../chip/targetIdentity");

// The caller keeps the existing chip/RTT probe lease while we select, use and close the transport.
async function withXrDapTarget(
    connection,
    cfg,
    probes,
    task,
    fallback,
    { requireWrite = false, assertLease = () => {} } = {}
) {
    const prepared = await prepareXrDapConnection(connection, cfg, probes.runOpenOcd);
    assertLease();
    const options = xrDapSessionConfig(prepared, cfg);
    if (!options) {
        if (nativeOnlyXrDapSpec(prepared, cfg))
            throw Object.assign(new Error("The XR-DAP endpoint requires a matching OpenOCD interface"), {
                code: "XRDAP_OPENOCD_UNAVAILABLE"
            });
        return fallback();
    }
    const session = new XrDapSamplingSession(options, { onTargetIdentity: reportTargetIdentity });
    let useFallback = false;
    let result;
    let failure;
    try {
        try {
            await session.start();
            if (requireWrite && !session.canWrite)
                throw Object.assign(new Error("The XR-DAP probe does not support writes"), {
                    code: "XRDAP_UNSUPPORTED_FIRMWARE"
                });
        } catch (error) {
            reportTargetMismatch(error);
            if (!canFallbackXrDap(options, error)) throw error;
            useFallback = true;
        }
        if (!useFallback) {
            assertLease();
            probes.assertCurrent(session);
            result = await task(session);
        }
    } catch (error) {
        failure = error;
    }
    if ((await session.stop({ discardPending: true }).catch(() => false)) === false)
        throw Object.assign(new Error("The XR-DAP probe connection has not closed", { cause: failure }), {
            code: "PROBE_EXIT_UNCONFIRMED"
        });
    if (failure) throw failure;
    if (!useFallback) return result;
    assertLease();
    return fallback();
}

module.exports = { withXrDapTarget };
