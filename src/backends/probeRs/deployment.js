"use strict";

const { normalizeNativeFlashChip } = require("../../hardware/native-flash-options");
const { deploymentError } = require("../../deployment/schema");

// Generic probe-rs deployment identity: supports ALL built-in chips and custom target YAML.
// Underlying native/probe-rs already uses keep_unwritten_bytes = true to preserve untouched sectors.
function prepareProbeRsDeploymentIdentity(service, plan) {
    if (plan.loader || plan.profile.mode === "external") {
        throw deploymentError("deployment.externalBackend");
    }
    const config = service.snapshot();
    const target = normalizeNativeFlashChip(config.probeRsChip, Boolean(config.probeRsTargetDescription));
    if (!target) throw deploymentError("deployment.target");
    const selected = service.requireSelectedProbe();
    return {
        target,
        probe: selected.probe || "probe-rs",
        transport: "swd",
        targetDescription: config.probeRsTargetDescription || "",
        probeSerial: selected.probeSerial || "",
        deviceId: selected.deviceId || ""
    };
}

module.exports = { prepareProbeRsDeploymentIdentity };
