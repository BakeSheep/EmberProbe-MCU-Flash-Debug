"use strict";

const { getXrDapNative } = require("./xrdapNative");
const { compileXrDapPlan, isXrDapProbeCandidate } = require("./xrdapPlan");
const { collectRuntimeHistoryLeaves, writableRamSectionRanges } = require("./services/liveWatchService");
const { CACHE_KEYS } = require("./cacheKeys");
const { probeFamily, trustedSerial } = require("../skills/_emberprobe/probe-connection");

function readActivePlanContext(controller, activeItems) {
    let ramSectionRanges = [];
    try {
        ramSectionRanges = writableRamSectionRanges(controller.host.readElfSymbols().memory?.sections);
    } catch {
        ramSectionRanges = [];
    }
    const { graphs, sidebar } = controller.consumerTypes();
    const graphNames = new Set([...graphs.values()].flatMap((map) => [...map.keys()]));
    const graphItems = activeItems.filter((item) => graphNames.has(item.name) || graphNames.has(item.parentName));
    const sidebarItems = activeItems.filter((item) => sidebar.has(item.name) || sidebar.has(item.parentName));
    return { graphItems, sidebarItems, ramSectionRanges };
}

function configuredXrDapSpec(cfg) {
    return String(cfg?.get?.("xrdap.spec", "") || "").trim();
}

function allowsXrDapTransport(transport = "auto") {
    return transport === "swd" || transport === "auto";
}

function nativeOnlyXrDapSpec(connection, cfg) {
    const requested = configuredXrDapSpec(cfg);
    const explicitEndpoint = /^(?:tcp:|serial:)\S|^COM\d+$|^\/dev\/\S/i.test(requested);
    return explicitEndpoint &&
        probeFamily(connection) === "cmsis-dap" &&
        allowsXrDapTransport(connection.transport) &&
        connection.selectionIdentity?.kind === "usb" &&
        connection.selection?.probe === "script-default" &&
        !connection.probeSerial
        ? requested
        : "";
}

function boundXrDapSpec(connection, requested) {
    if (probeFamily(connection) !== "cmsis-dap" || !allowsXrDapTransport(connection.transport)) return "";
    const identity = connection.selectionIdentity;
    if (identity?.kind === "tcp" && identity.endpoint) {
        const spec = `tcp:${identity.endpoint}`;
        if (requested) return requested.toLowerCase() === spec.toLowerCase() ? spec : "";
        return isXrDapProbeCandidate({ host: identity.endpoint }) ? spec : "";
    }
    if (identity?.kind !== "usb" || !identity.serial || connection.adapterBackend === "hid") return "";
    const device = connection.inventory?.devices?.find((entry) => entry.id === identity.deviceId);
    const spec = `usb:${identity.serial}`;
    // Only the preflight-selected USB serial can be opened. A generic "usb" request still uses that serial.
    if (
        requested === spec ||
        ((!requested || requested === "usb") &&
            isXrDapProbeCandidate({
                ...device,
                serial: identity.serial,
                name: device?.product || device?.name
            }))
    )
        return spec;
    return "";
}

function compileActivePlan(controller, cfg, activeItems) {
    const { graphItems, sidebarItems, ramSectionRanges } = readActivePlanContext(controller, activeItems);
    return compileXrDapPlan({
        graphItems,
        sidebarItems,
        ramSectionRanges,
        frequencyHz: controller.frequencyHz,
        unlimited: controller.unlimitedEnabled(),
        unlimitedPeriodUs: cfg?.get?.("xrdap.unlimitedPeriodUs", 200)
    });
}

function selectXrDapSessionConfig({ controller, cfg, connection, activeItems, intervalMs }) {
    if (controller.host._rtt?.requiresSharedSampling?.() || controller.host._debugBridge?.hasSession) return null;
    const spec = boundXrDapSpec(connection, configuredXrDapSpec(cfg)) || nativeOnlyXrDapSpec(connection, cfg);
    if (!spec || !compileActivePlan(controller, cfg, activeItems).supported || !getXrDapNative().available) return null;
    return {
        ...connection,
        backend: "xrdap",
        isolated: true,
        spec,
        clockHz: Math.min(50000, connection.samplingAdapterSpeedKhz || connection.adapterSpeedKhz || 4000) * 1000,
        frequencyHz: controller.frequencyHz,
        unlimitedPeriodUs: cfg?.get?.("xrdap.unlimitedPeriodUs", 200),
        intervalMs
    };
}

function canKeepXrDapSession(controller, activeItems) {
    if (!controller.session || controller.session.options?.backend !== "xrdap") return true;
    const cfg = controller._vscode?.workspace?.getConfiguration?.("emberprobe");
    return compileActivePlan(controller, cfg, activeItems).supported;
}

function hasConnectedXrDapProbe(controller) {
    const cfg = controller?._vscode?.workspace?.getConfiguration?.("emberprobe");
    if (!allowsXrDapTransport(cfg?.get?.("transport", "auto"))) return false;
    const session = controller?.session;
    const requested = configuredXrDapSpec(cfg);
    if (session?.options?.selectionIdentity)
        return (
            !session.options.xrdapStartFailed &&
            !!(boundXrDapSpec(session.options, requested) || nativeOnlyXrDapSpec(session.options, cfg)) &&
            getXrDapNative().available
        );
    const pcs = controller?.host?._probeConnectionService;
    const connCfg = pcs?.getConfig?.() || {};
    const remembered = pcs?.getSuccessfulConnection?.();
    const probe = connCfg.debugger || connCfg.probe || remembered?.probe;
    if (probe && probeFamily({ probe }) !== "cmsis-dap") return false;
    const pick = remembered?.source === "user" && remembered.probe === probe ? remembered : null;
    const serial = connCfg.probeSerial || pick?.probeSerial || "";
    const devices =
        (controller.host._connectedProbes || controller.host._probes)?.inventory?.()?.latest?.inventory?.devices || [];
    const matches = devices.filter(
        (device) =>
            device.family === "cmsis-dap" &&
            (!pick?.deviceId || connCfg.probeSerial || device.id === pick.deviceId) &&
            (!serial || trustedSerial(device, "cmsis-dap") === serial)
    );
    const device = matches.length === 1 ? matches[0] : null;
    const exactSerial = serial || trustedSerial(device, "cmsis-dap");
    if (!exactSerial || matches.length > 1 || (!device && pick?.deviceId)) return false;
    const available =
        requested === `usb:${exactSerial}` ||
        ((!requested || requested === "usb") &&
            isXrDapProbeCandidate({ ...device, serial: exactSerial, name: device?.product || device?.name }));
    return available && getXrDapNative().available;
}

function canUpgradeToXrDapSession(controller, activeItems) {
    const connection = controller.session?.options;
    if (!connection || connection.backend === "xrdap" || connection.xrdapStartFailed) return false;
    const cfg = controller._vscode?.workspace?.getConfiguration?.("emberprobe");
    return (
        selectXrDapSessionConfig({
            controller,
            cfg,
            connection,
            activeItems,
            intervalMs: controller.intervalMs
        }) !== null
    );
}

function deliverRawSampleFrames(controller, frames, consumers) {
    if (!Array.isArray(frames) || !frames.length) return;
    const types = controller.cachedConsumerTypes();
    const graphNames = consumers && new Set(consumers.graphNames);
    const sidebarNames = consumers && new Set(consumers.sidebarNames);
    const lastFrame = frames[frames.length - 1];

    for (const entry of controller.chartConsumers()) {
        if (
            !entry.historySignature ||
            (entry.archiveOnly && entry.historyScope !== controller.host._debugSamplingScope(entry.watchKey))
        ) {
            controller.host._historyFeed.configure(entry, frames[0].t);
        }
        const scope = controller.host._debugSamplingScope(entry.watchKey);
        const graphTypeMap = types.graphs.get(entry.watchKey);
        const compMap = controller.compositeMap(entry.watchKey);
        const historyTypeMap = entry.historyTypes || graphTypeMap;
        const archiveNames = entry.archiveNames;
        const historyBatch = [];
        const archiveRows = [];
        let lastDecoded = null;

        for (const frame of frames) {
            const t = frame.t;
            if (entry.historyClearedAt !== undefined && t <= entry.historyClearedAt) continue;
            const rawSamples = graphNames
                ? frame.samples.filter((sample) => graphNames.has(sample.name))
                : frame.samples;
            const decoded = controller.host._liveWatchService.decodeConsumerSamples(
                rawSamples,
                t,
                graphTypeMap,
                compMap,
                entry.latestSamples
            );
            lastDecoded = decoded;
            const runtimeLeaves = decoded.compositeSamples.length
                ? collectRuntimeHistoryLeaves(
                      decoded.compositeSamples,
                      controller.host._scalarWatchList(entry.watchKey),
                      controller.panelRuntimeExpansions(entry.watchKey),
                      (entry.runtimeHistoryLeaves ||= new Map())
                  )
                : { samples: [], added: false };
            if (runtimeLeaves.added) controller.host._historyFeed.configure(entry, t);
            const recorded = entry.historyItems
                ? controller.host._liveWatchService.decodeHistorySamples(
                      rawSamples,
                      t,
                      entry.historyItems,
                      runtimeLeaves.samples.concat(decoded.scalarSamples)
                  )
                : decoded.scalarSamples;
            if (!recorded.length) continue;
            for (const s of recorded) historyBatch.push(s);
            archiveRows.push({
                timestampMs: t,
                samples: recorded.map((sample) => {
                    let archiveName = archiveNames?.get(sample.name);
                    if (!archiveName) {
                        const spec = historyTypeMap?.get(sample.name);
                        const type = typeof spec === "string" ? spec : spec?.type;
                        archiveName = `${sample.name} [${type}]`;
                    }
                    const historyIdentity = entry.historyIdentities?.get(sample.name);
                    return {
                        ...sample,
                        name: archiveName,
                        ...(historyIdentity ? { historyIdentity } : {})
                    };
                })
            });
        }

        if (entry.ready && lastDecoded && (lastDecoded.scalarSamples.length || lastDecoded.compositeSamples.length)) {
            controller._postWebviewBatch(entry, lastDecoded.scalarSamples, lastDecoded.compositeSamples, lastFrame.t);
        }
        if (historyBatch.length && controller.host._chartHistory && !entry.archiveOnly) {
            controller.host._historyFeed.queueAppend(entry, historyBatch, lastFrame.t);
        }
        if (archiveRows.length) {
            controller.host._samplingArchive.appendFrames(archiveRows, scope);
        }
    }

    if (!sidebarNames || sidebarNames.size > 0) {
        const sidebarRaw = sidebarNames
            ? lastFrame.samples.filter((sample) => sidebarNames.has(sample.name))
            : lastFrame.samples;
        if (sidebarRaw.length) {
            const sidebar = controller.host._liveWatchService.decodeConsumerSamples(
                sidebarRaw,
                lastFrame.t,
                types.sidebar,
                controller.compositeMap(CACHE_KEYS.sidebarWatchList),
                controller.host._latestSidebarSamples,
                controller.host._writes?.sidebarWriteContext?.()?.id ?? null
            );
            if (sidebar.scalarSamples.length || sidebar.compositeSamples.length) {
                controller._postSidebarBatch(sidebar.scalarSamples, sidebar.compositeSamples, lastFrame.t);
            }
        }
    }
}

module.exports = {
    selectXrDapSessionConfig,
    nativeOnlyXrDapSpec,
    hasConnectedXrDapProbe,
    canKeepXrDapSession,
    canUpgradeToXrDapSession,
    deliverRawSampleFrames
};
