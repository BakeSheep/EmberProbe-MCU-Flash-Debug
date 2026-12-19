"use strict";
const fs = require("fs");
const path = require("path");
const summary = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../coverage/coverage-summary.json"), "utf8"));
const modules = [
    "debugLifecycle.js",
    "samplingCoordinator.js",
    "watchListStore.js",
    "agentRoutes.js",
    "agentFlashService.js",
    "svdDerivation.js",
    "svdWriteConstraints.js",
    "svdModelService.js",
    "svdPeripheralService.js",
    "elfService.js",
    "peripheralViewService.js",
    "nativeDebug.js",
    "nativeFlashService.js",
    "nativeSamplingService.js",
    "samplingConfiguration.js",
    "samplingSessionLauncher.js",
    "batchedFrameDelivery.js"
];
const thresholds = { lines: 80, statements: 80, functions: 75, branches: 65 };
for (const name of modules) {
    const entry = Object.entries(summary).find(([file]) => file.replace(/\\/g, "/").endsWith("/src/services/" + name));
    if (!entry) throw new Error("Missing coordinator coverage: " + name);
    for (const [metric, minimum] of Object.entries(thresholds)) {
        if (entry[1][metric].pct < minimum)
            throw new Error(`${name}: ${metric} ${entry[1][metric].pct}% < ${minimum}%`);
    }
}
for (const suffix of [
    "/src/elfFile.js",
    "/src/svdWorker.js",
    "/src/probeRsSession.js",
    "/src/probeRsPeripheral.js",
    "/src/probeRsRtt.js",
    "/src/hardware/cortexMCore.js",
    "/src/hardware/cmsisDapSwd.js",
    "/src/hardware/cmsisDapTcpBridge.js",
    "/src/sampling/streamReadPlan.js",
    "/src/sampling/streamWriteOps.js",
    "/src/sampling/streamThroughput.js",
    "/src/sampling/streamWatchdog.js",
    "/src/xrdapPlan.js",
    "/src/xrdapRtt.js",
    "/src/xrdapSession.js",
    "/src/xrdapControllerHelper.js",
    "/src/backends/contract.js",
    "/src/backends/registry.js",
    "/src/backends/router.js",
    "/src/backends/workerRegistry.js",
    "/src/backends/openocd/index.js",
    "/src/backends/openocd/bridgedFacets.js",
    "/src/hardware/openocdFlashExec.js",
    "/src/backends/probeRs/index.js",
    "/src/backends/xrdap/index.js",
    "/src/backends/nearDap/index.js",
    "/src/backends/externalGdb/index.js"
]) {
    const entry = Object.entries(summary).find(([file]) => file.replace(/\\/g, "/").endsWith(suffix));
    if (!entry) throw new Error("Missing safety coverage: " + suffix);
    for (const [metric, minimum] of Object.entries(thresholds))
        if (entry[1][metric].pct < minimum) throw new Error(suffix + ": insufficient " + metric + " coverage");
}
console.log("Coordinator and safety coverage gates passed");
