"use strict";

const { normalizeProbeSerial } = require("../../hardware/probeConnection");
const { deploymentError } = require("../../deployment/schema");

// Generic OpenOCD deployment identity: works with ANY OpenOCD target script and ANY standard
// USB probe. Auto-binds when exactly one USB probe with a unique serial matches the debugger.
async function prepareOpenOcdDeploymentIdentity(host, plan) {
    const config = host._probeConnectionService.getConfig();
    if (!config.mcu) throw deploymentError("deployment.openocdTarget");
    const debuggerCfg = config.debugger || (await host._probeConnectionService.resolveProbe());
    if (!debuggerCfg) throw deploymentError("deployment.openocdProbe");

    let pick = host._probeConnectionService.getSuccessfulConnection();
    let probeSerial = pick?.probe === debuggerCfg ? pick.probeSerial || "" : "";
    let deviceId = pick?.probe === debuggerCfg ? pick.deviceId || "" : "";

    // If the user has not manually clicked a probe card, auto-bind when exactly 1 USB probe matches.
    if (!probeSerial && host._connectedProbes?.scan) {
        const inventory = await host._connectedProbes.scan().catch(() => null);
        const family = debuggerCfg
            .replace(/^interface\//, "")
            .replace(/\.cfg$/i, "")
            .toLowerCase();
        const matches = (inventory?.devices || []).filter(
            (dev) =>
                dev.selectable !== false &&
                dev.serial &&
                (!family ||
                    String(dev.family || "")
                        .toLowerCase()
                        .includes(family.split("-")[0]))
        );
        if (matches.length === 1) {
            probeSerial = normalizeProbeSerial(matches[0].serial, matches[0].family) || matches[0].serial;
            deviceId = matches[0].id || "";
        }
    }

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
