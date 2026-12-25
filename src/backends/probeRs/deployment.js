"use strict";
const { normalizeNativeFlashChip } = require("../../hardware/native-flash-options");
const { invalid } = require("../../services/deploymentPlan");
const { checkLayout } = require("../../hardware/deploymentLayout");

function deploymentIdentity(service, plan) {
    const config = service.snapshot();
    const target = normalizeNativeFlashChip(config.probeRsChip);
    if (config.probeRsTargetDescription || config.probeRsNativePath) throw invalid("deployment.target");
    checkLayout(plan, target);
    const { probeSerial, deviceId } = service.requireSelectedProbe();
    return { target, probeSerial, deviceId };
}

module.exports = { deploymentIdentity };
