"use strict";

const { getXrDapNative } = require("./xrdapNative");
const { compileXrDapPlan, isXrDapProbeCandidate, buildXrDapSpecFromProbe } = require("./xrdapPlan");
const { collectRuntimeHistoryLeaves, writableRamSectionRanges } = require("./services/liveWatchService");
const { CACHE_KEYS } = require("./cacheKeys");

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

function isNonCmsisDebuggerCfg(debuggerCfg) {
    const lower = String(debuggerCfg || "")
        .trim()
        .toLowerCase();
    return Boolean(lower) && !lower.includes("cmsis-dap");
}

function resolveLiveProbeInfo(controller, debuggerCfg, { connCfg, remembered, xrdapSpec }) {
    const serial = connCfg.probeSerial || remembered.probeSerial || "";
    const vid = remembered.vid || "";
    const pid = remembered.pid || "";
    const name = typeof debuggerCfg === "string" ? debuggerCfg : "";
    const baseInfo = { serial, vid, pid, name };
    if (isXrDapProbeCandidate(baseInfo, { xrdapSpec })) return baseInfo;
    if (isNonCmsisDebuggerCfg(debuggerCfg)) return baseInfo;

    const devices =
        (controller.host._connectedProbes || controller.host._probes)?.inventory?.()?.latest?.inventory?.devices || [];
    const matches = devices.filter((device) => {
        if (!device) return false;
        if (serial && device.serial !== serial) return false;
        return isXrDapProbeCandidate({
            serial: device.serial || "",
            vid: device.vid || "",
            pid: device.pid || "",
            name: device.product || device.name || ""
        });
    });
    if (matches.length === 1 || (serial && matches.length > 0)) {
        const picked = matches[0];
        return {
            serial: picked.serial || serial,
            vid: picked.vid || vid,
            pid: picked.pid || pid,
            name: picked.product || picked.name || name
        };
    }
    return baseInfo;
}

function selectXrDapSessionConfig({ controller, cfg, debuggerCfg, mcuCore, activeItems, intervalMs }) {
    if (controller.host._rtt?.holdsProbe?.()) return null;
    if (controller.host._debugBridge?.hasSession) return null;
    const transport = String(cfg?.get?.("transport", "auto") || "auto").toLowerCase();
    if (transport === "jtag") return null;
    const native = getXrDapNative();
    if (!native.available) return null;

    const pcs = controller.host._probeConnectionService;
    const connCfg = pcs?.getConfig?.() || {};
    const remembered = pcs?.getSuccessfulConnection?.() || {};
    const xrdapSpec = String(cfg?.get?.("xrdap.spec", "") || "").trim();
    const probeInfo = resolveLiveProbeInfo(controller, debuggerCfg, { connCfg, remembered, xrdapSpec });
    const isCandidate = isXrDapProbeCandidate(probeInfo, { xrdapSpec });
    if (!isCandidate) return null;

    const { graphItems, sidebarItems, ramSectionRanges } = readActivePlanContext(controller, activeItems);
    const unlimitedPeriodUs = Number(cfg?.get?.("xrdap.unlimitedPeriodUs", 200)) || 200;
    const compiled = compileXrDapPlan({
        graphItems,
        sidebarItems,
        ramSectionRanges,
        frequencyHz: controller.frequencyHz,
        unlimited: controller.unlimitedEnabled(),
        unlimitedPeriodUs
    });
    if (!compiled.supported) return null;

    const rawSamplingSpeed = Number(cfg?.get?.("samplingAdapterSpeedKhz", 0)) || 0;
    const rawAdapterSpeed = Number(cfg?.get?.("adapterSpeedKhz", 0)) || 0;
    const speedKhz = rawSamplingSpeed || rawAdapterSpeed || 4000;
    const settingsIdentity =
        typeof pcs?._effectiveSettingsIdentity === "function"
            ? pcs._effectiveSettingsIdentity(connCfg, remembered)
            : undefined;
    return {
        backend: "xrdap",
        isolated: true,
        spec: buildXrDapSpecFromProbe(probeInfo, { xrdapSpec }),
        clockHz: Math.max(100_000, speedKhz * 1000),
        target: mcuCore,
        probe: debuggerCfg,
        transport,
        probeSerial: probeInfo.serial || "",
        adapterSpeedKhz: rawAdapterSpeed || speedKhz,
        samplingAdapterSpeedKhz: rawSamplingSpeed,
        cmsisDapQuirk: connCfg.cmsisDapQuirk || "auto",
        ...(settingsIdentity ? { settingsIdentity } : {}),
        ...(probeInfo.serial ? { selectionIdentity: { kind: "usb", serial: probeInfo.serial, anonymous: false } } : {}),
        frequencyHz: controller.frequencyHz,
        unlimitedPeriodUs,
        intervalMs
    };
}

function canKeepXrDapSession(controller, activeItems) {
    if (!controller.session || controller.session.options?.backend !== "xrdap") return true;
    const cfg = controller._vscode?.workspace?.getConfiguration?.("emberprobe");
    const { graphItems, sidebarItems, ramSectionRanges } = readActivePlanContext(controller, activeItems);
    const unlimitedPeriodUs = Number(cfg?.get?.("xrdap.unlimitedPeriodUs", 200)) || 200;
    return compileXrDapPlan({
        graphItems,
        sidebarItems,
        ramSectionRanges,
        frequencyHz: controller.frequencyHz,
        unlimited: controller.unlimitedEnabled(),
        unlimitedPeriodUs
    }).supported;
}

async function resolveXrDapSessionConfig(args) {
    const direct = selectXrDapSessionConfig(args);
    if (direct) return direct;
    const inv = (args?.controller?.host?._connectedProbes || args?.controller?.host?._probes)?.inventory?.();
    if (
        inv &&
        !inv.latest?.inventory?.devices?.length &&
        typeof inv.scan === "function" &&
        !isNonCmsisDebuggerCfg(args?.debuggerCfg)
    ) {
        try {
            await inv.scan();
        } catch {
            return null;
        }
        return selectXrDapSessionConfig(args);
    }
    return null;
}

function hasConnectedXrDapProbe(controller) {
    const native = getXrDapNative();
    if (!native.available) return false;
    const cfg = controller?._vscode?.workspace?.getConfiguration?.("emberprobe");
    const transport = String(cfg?.get?.("transport", "auto") || "auto").toLowerCase();
    if (transport === "jtag") return false;
    const pcs = controller?.host?._probeConnectionService;
    const connCfg = pcs?.getConfig?.() || {};
    const remembered = pcs?.getSuccessfulConnection?.() || {};
    const xrdapSpec = String(cfg?.get?.("xrdap.spec", "") || "").trim();
    const debuggerCfg = connCfg.debugger || connCfg.probe || remembered.probe || "";
    const probeInfo = resolveLiveProbeInfo(controller, debuggerCfg, { connCfg, remembered, xrdapSpec });
    return isXrDapProbeCandidate(probeInfo, { xrdapSpec });
}

function canUpgradeToXrDapSession(controller, activeItems) {
    if (!controller.session || controller.session.options?.backend === "xrdap") return false;
    const cfg = controller._vscode?.workspace?.getConfiguration?.("emberprobe");
    return (
        selectXrDapSessionConfig({
            controller,
            cfg,
            debuggerCfg: controller.session.options?.probe || "",
            mcuCore: controller.session.options?.target || "",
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
    resolveXrDapSessionConfig,
    hasConnectedXrDapProbe,
    canKeepXrDapSession,
    canUpgradeToXrDapSession,
    deliverRawSampleFrames
};
