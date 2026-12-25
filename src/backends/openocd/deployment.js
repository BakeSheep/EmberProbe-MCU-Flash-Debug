"use strict";
const { f407EraseRanges } = require("../../hardware/deploymentLayout");
const { normalizeProbeSerial } = require("../../hardware/probeConnection");
const { invalid } = require("../../services/deploymentPlan");
const { assertObservedFlashIdentity } = require("../../flashAuthorization");

function externalIdentity(plan, settings) {
    const { board, layout, sha256 } = plan.externalLoader;
    const entries = settings?.inspect?.("trustedExternalFlash")?.globalValue;
    const trusted =
        Array.isArray(entries) && entries.length <= 32
            ? entries.filter(
                  (entry) =>
                      entry?.board === board &&
                      entry.layout === layout &&
                      entry.sha256 === sha256 &&
                      entry.applicationBytes === plan.storage.applicationBytes
              )
            : [];
    const uid = trusted[0]?.uid;
    if (trusted.length !== 1 || typeof uid !== "string" || !/^[0-9a-f]{24}$/i.test(uid) || /^(0{24}|f{24})$/i.test(uid))
        throw invalid("deployment.loaderTrust");
    const { base, sector } = plan.storage;
    const image = plan.images[0];
    if (plan.images.length !== 1 || image.role !== "application" || image.format !== "bin")
        throw invalid("deployment.loaderOnly");
    const end = image.ranges[0][1];
    const eraseEnd = base + Math.ceil((end - base) / sector) * sector;
    return {
        external: { board, layout, sha256, uid: uid.toUpperCase(), sector, bytes: end - base, binSha256: image.sha256 },
        eraseRanges: [[base, eraseEnd]]
    };
}

function deploymentIdentity(service, plan, settings = undefined) {
    const config = service.getConfig();
    const pick = service.getSuccessfulConnection();
    if (
        (plan.storage
            ? plan.target !== "STM32H750VB" || config.mcu !== "stm32h7x.cfg"
            : plan.target !== "STM32F407VG" || config.mcu !== "stm32f4x.cfg") ||
        !["stlink.cfg", "cmsis-dap.cfg", "jlink.cfg"].includes(config.debugger) ||
        config.openocdFlashPreset
    )
        throw invalid(plan.storage ? "deployment.externalBackend" : "deployment.openocd");
    if (
        pick?.source !== "user" ||
        pick.probe !== config.debugger ||
        !pick.deviceId ||
        !pick.probeSerial ||
        normalizeProbeSerial(pick.probeSerial, pick.family) !== pick.probeSerial
    )
        throw invalid("deployment.usb");
    return {
        target: plan.target,
        script: config.mcu,
        probe: pick.probe,
        probeSerial: pick.probeSerial,
        deviceId: pick.deviceId,
        transport: config.transport || "auto",
        ...(plan.storage ? externalIdentity(plan, settings) : { eraseRanges: f407EraseRanges(plan) })
    };
}

// The saved selection alone is insufficient. Require a fresh USB inventory match
// and the same exact serial filter in the launch, without interactive repicking.
function assertDeploymentConnection(identity, connection, executable) {
    const selected = connection.selectionIdentity;
    if (
        !connection.inventory?.available ||
        connection.inventory.partial ||
        connection.openocd !== executable ||
        connection.probe !== identity.probe ||
        connection.target !== identity.script ||
        connection.openocdFlashPreset ||
        selected?.kind !== "usb" ||
        selected.anonymous ||
        selected.serial !== identity.probeSerial ||
        selected.deviceId !== identity.deviceId ||
        connection.adapterSerial !== identity.probeSerial ||
        connection.targetCheck ||
        connection.cmsisDapTcp
    )
        throw invalid("deployment.usb");
    assertObservedFlashIdentity({ ...identity, target: identity.script }, connection);
}
module.exports = { deploymentIdentity, assertDeploymentConnection };
