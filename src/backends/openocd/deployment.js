"use strict";

const { normalizeProbeSerial, trustedSerial, probeFamily } = require("../../hardware/probeConnection");
const { deploymentError } = require("../../deployment/schema");

// Automatic binding requires one matching USB probe with an enforceable serial.
async function prepareOpenOcdDeploymentIdentity(host, plan) {
    const config = host._probeConnectionService.getConfig();
    if (!config.mcu) throw deploymentError("deployment.openocdTarget");
    const debuggerCfg = config.debugger || (await host._probeConnectionService.resolveProbe());
    if (!debuggerCfg) throw deploymentError("deployment.openocdProbe");

    const pick = host._probeConnectionService.getSuccessfulConnection();
    let probeSerial = pick?.probe === debuggerCfg ? pick.probeSerial || "" : "";
    let deviceId = pick?.probe === debuggerCfg ? pick.deviceId || "" : "";
    const selection = pick?.probe === debuggerCfg ? pick.selectionIdentity : null;
    if (selection?.kind === "tcp" && String(selection.profile || "").startsWith("kittylink:")) {
        return {
            target: plan.profile.target || config.mcu.replace(/\.cfg$/i, ""),
            script: config.mcu,
            probe: debuggerCfg,
            probeSerial: "",
            transport: config.transport || "auto",
            bridgedIdentity: {
                kind: "tcp",
                endpoint: selection.endpoint,
                profile: selection.profile
            }
        };
    }

    // If the user has not manually clicked a probe card, auto-bind when exactly 1 USB probe matches.
    if (!probeSerial && host._connectedProbes?.scan) {
        const inventory = await host._connectedProbes.scan().catch(() => null);
        const family = probeFamily({ probe: debuggerCfg });
        const matches = (inventory?.devices || []).filter(
            (dev) => family && dev.selectable !== false && dev.family === family
        );
        if (!inventory?.partial && matches.length === 1) {
            probeSerial = trustedSerial(matches[0], family);
            deviceId = matches[0].id || "";
        }
    }
    probeSerial = normalizeProbeSerial(probeSerial, probeFamily({ probe: debuggerCfg }));
    if (!probeSerial) throw deploymentError("deployment.probeIdentity");

    return {
        target: plan.profile.target || config.mcu.replace(/\.cfg$/i, ""),
        script: config.mcu,
        probe: debuggerCfg,
        probeSerial,
        deviceId,
        transport: config.transport || "auto"
    };
}

module.exports = { prepareOpenOcdDeploymentIdentity };
