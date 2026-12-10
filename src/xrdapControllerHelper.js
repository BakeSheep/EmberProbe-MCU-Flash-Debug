"use strict";

const { randomUUID } = require("crypto");
const fs = require("fs");
const path = require("path");
const { resolveOpenOcdLaunch, buildOpenOcdConfigArgs } = require("./openocdScripts");
const { getXrDapNative } = require("./xrdapNative");
const { MAX_XRDAP_ITEMS, compileXrDapPlan, isXrDapMemoryAp, isXrDapProbeCandidate } = require("./xrdapPlan");
const { collectRuntimeHistoryLeaves, writableRamSectionRanges } = require("./services/liveWatchService");
const { runOpenOcdOnce } = require("./services/openocdExec");
const { serializeError } = require("./services/errorEnvelope");
const { CACHE_KEYS } = require("./cacheKeys");
const { normalizeProbeSerial, probeFamily, trustedSerial } = require("./hardware/probeConnection");
const { normalizeSamplingLimits, parseTcpTarget } = require("./backends/contract");
const { XRDAP_MAX_FREQUENCY_HZ } = require("./samplingFrequency");

const XRDAP_SAMPLING_LIMITS = normalizeSamplingLimits({ maxFrequencyHz: XRDAP_MAX_FREQUENCY_HZ, maxClockKhz: 50000 });

const FALLBACK_ERRORS = new Set([
    "XRDAP_NATIVE_UNAVAILABLE",
    "XRDAP_UNSUPPORTED_FIRMWARE",
    "XRDAP_IO",
    "XRDAP_TIMEOUT",
    "XRDAP_PROTOCOL",
    "XRDAP_TARGET",
    "XRDAP_STATUS"
]);
const bundledMemoryPorts = new WeakMap();
const MAX_CACHED_MEMORY_PORTS = 32;

function canFallbackXrDap(options, error) {
    return !options.nativeOnly && FALLBACK_ERRORS.has(error.code);
}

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

function validateXrDapSpec(value) {
    const spec = String(value ?? "").trim();
    if (!spec) return "";
    if (spec.length > 300 || /[\x00-\x1f\x7f]/.test(spec))
        throw Object.assign(new Error("XR-DAP spec must not contain control characters"), {
            code: "INVALID_CONFIG_VALUE"
        });
    if (spec === "usb") return spec;
    if (/^usb:/i.test(spec)) {
        const serial = spec.slice(4);
        if (!serial)
            throw Object.assign(new Error("XR-DAP usb spec requires a serial number"), {
                code: "INVALID_CONFIG_VALUE"
            });
        try {
            normalizeProbeSerial(serial);
        } catch (error) {
            throw Object.assign(new Error(error.message), { code: "INVALID_CONFIG_VALUE" });
        }
        return spec;
    }
    if (/^tcp:/i.test(spec)) {
        try {
            parseTcpTarget(spec);
        } catch (error) {
            throw Object.assign(new Error(error.message), { code: "INVALID_CONFIG_VALUE" });
        }
        return spec;
    }
    if (/^serial:/i.test(spec)) {
        const device = spec.slice(7);
        if (!device || /\s/.test(device))
            throw Object.assign(new Error("XR-DAP serial spec requires a device path without whitespace"), {
                code: "INVALID_CONFIG_VALUE"
            });
        return spec;
    }
    if (/^COM\d+$/i.test(spec) || /^\/dev\/\S+$/.test(spec)) return spec;
    throw Object.assign(
        new Error(
            'XR-DAP spec must be "", "usb", "usb:<serial>", "tcp:<host>:<port>", "serial:<port>", or a COM/dev path'
        ),
        { code: "INVALID_CONFIG_VALUE" }
    );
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
    if (identity?.kind !== "usb" || !identity.serial) return "";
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

function selectedXrDapSpec(connection, cfg) {
    if (connection.adapterBackend === "hid" || connection.profile?.backend === "hid") return "";
    return boundXrDapSpec(connection, configuredXrDapSpec(cfg)) || nativeOnlyXrDapSpec(connection, cfg);
}

function bundledMemoryPortKey(connection) {
    try {
        const launch = resolveOpenOcdLaunch(
            connection.openocd,
            connection.probe,
            connection.target,
            connection.transport
        );
        const prefix = path.dirname(path.dirname(launch.executable));
        const inventory = path.join(prefix, "distro-info", "emberprobe-targets.json");
        // Custom OpenOCD search paths can source mutable scripts. Re-evaluate those on each connection.
        const stamps = [inventory, launch.executable, launch.probePath, launch.targetPath].map((file) => {
            const stat = fs.statSync(file);
            return [file, stat.mtimeMs, stat.ctimeMs, stat.size];
        });
        return JSON.stringify([stamps, buildOpenOcdConfigArgs(launch, connection.transport, connection)]);
    } catch {
        return "";
    }
}

// Query the same target and transport that OpenOCD would use, before either backend opens the probe.
async function prepareXrDapConnection(connection, cfg, run = runOpenOcdOnce) {
    if (!selectedXrDapSpec(connection, cfg) || !getXrDapNative().available) return connection;
    const key = bundledMemoryPortKey(connection);
    let cache = bundledMemoryPorts.get(run);
    if (key && cache?.has(key)) return { ...connection, xrdapMemoryAp: cache.get(key) };
    try {
        const result = await run({
            ...connection,
            executable: connection.openocd,
            targetCheck: null, // runOpenOcdOnce would otherwise insert init and read the chip.
            timeoutMs: 5000,
            waitForCloseOnTimeout: true,
            buildCommands: () => [
                "noinit",
                "set t [target current]",
                'if {[transport select] eq "swd" && [llength [dap names]] == 1 && [$t cget -type] eq "cortex_m" ' +
                    '&& [$t cget -endian] eq "little" ' +
                    '&& ![catch {$t cget -ap-num} ap]} {echo "EP_XRDAP_AP=$ap"}',
                "shutdown"
            ]
        });
        const marker = result.openocdTail.find((line) => /^EP_XRDAP_AP=\d+$/.test(line));
        const ap = marker ? Number(marker.slice("EP_XRDAP_AP=".length)) : null;
        if (result.exitCode === 0 && isXrDapMemoryAp(ap)) {
            if (key) {
                if (!cache) bundledMemoryPorts.set(run, (cache = new Map()));
                cache.set(key, ap);
                if (cache.size > MAX_CACHED_MEMORY_PORTS) cache.delete(cache.keys().next().value);
            }
            return { ...connection, xrdapMemoryAp: ap };
        }
    } catch {
        // A target that requires AP discovery or a different transport stays with OpenOCD.
    }
    return connection;
}

function compileActivePlan(controller, cfg, activeItems, memoryAp) {
    const { graphItems, sidebarItems, ramSectionRanges } = readActivePlanContext(controller, activeItems);
    return compileXrDapPlan({
        graphItems,
        sidebarItems,
        ramSectionRanges,
        memoryAp,
        frequencyHz: controller.frequencyHz,
        unlimited: controller.unlimitedEnabled(),
        unlimitedPeriodUs: cfg?.get?.("xrdap.unlimitedPeriodUs", 200)
    });
}

function selectXrDapSessionConfig({ controller, cfg, connection, activeItems, intervalMs }) {
    const rtt = controller.host._rtt;
    if (
        (rtt?.requiresSharedOpenOcdSampling?.() ?? rtt?.requiresSharedSampling?.()) ||
        controller.host._debugBridge?.hasSession
    )
        return null;
    const config = xrDapSessionConfig(connection, cfg);
    if (!config) return null;
    const plan = compileActivePlan(controller, cfg, activeItems, connection.xrdapMemoryAp);
    if (plan.supported === false) return { reason: plan.reason };
    return { config: { ...config, frequencyHz: controller.frequencyHz, intervalMs } };
}

function xrDapSessionConfig(connection, cfg) {
    const spec = selectedXrDapSpec(connection, cfg);
    if (!spec || !isXrDapMemoryAp(connection.xrdapMemoryAp) || !getXrDapNative().available) return null;
    const nativeEndpoint = nativeOnlyXrDapSpec(connection, cfg);
    const tcp = /^tcp:/i.test(nativeEndpoint);
    const xrdapSessionId = randomUUID();
    return {
        ...connection,
        ...(nativeEndpoint
            ? {
                  backendKind: tcp ? "tcp" : "serial",
                  selectionIdentity: {
                      kind: tcp ? "tcp" : "serial",
                      endpoint: nativeEndpoint.replace(/^(?:tcp|serial):/i, ""),
                      profile: connection.selectionIdentity.profile,
                      // A serial port path can be reassigned to another physical device.
                      anonymous: !tcp,
                      ...(tcp ? {} : { sessionId: xrdapSessionId })
                  }
              }
            : {}),
        backend: "xrdap",
        limits: XRDAP_SAMPLING_LIMITS,
        isolated: true,
        nativeOnly: !!nativeEndpoint,
        spec,
        xrdapSessionId,
        configuredXrDapSpec: configuredXrDapSpec(cfg),
        clockHz: Math.min(50000, connection.samplingAdapterSpeedKhz || connection.adapterSpeedKhz || 4000) * 1000,
        unlimitedPeriodUs: cfg?.get?.("xrdap.unlimitedPeriodUs", 200)
    };
}

function canKeepXrDapSession(controller, activeItems) {
    if (!controller.session || controller.session.options?.backend !== "xrdap") return true;
    const cfg = controller._vscode?.workspace?.getConfiguration?.("emberprobe");
    return compileActivePlan(controller, cfg, activeItems, controller.session.options.xrdapMemoryAp).supported;
}

function hasConnectedXrDapProbe(controller) {
    const cfg = controller?._vscode?.workspace?.getConfiguration?.("emberprobe");
    if (!allowsXrDapTransport(cfg?.get?.("transport", "auto"))) return false;
    const session = controller?.session;
    const requested = configuredXrDapSpec(cfg);
    if (session?.options?.selectionIdentity)
        return (
            !session.options.xrdapStartFailed &&
            isXrDapMemoryAp(session.options.xrdapMemoryAp) &&
            (session.options.backend === "xrdap" || !!selectedXrDapSpec(session.options, cfg))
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
    if (connection.backendId && connection.backendId !== "openocd") return false;
    const cfg = controller._vscode?.workspace?.getConfiguration?.("emberprobe");
    return !!selectXrDapSessionConfig({
        controller,
        cfg,
        connection,
        activeItems,
        intervalMs: controller.intervalMs
    })?.config;
}

function xrdapFallbackStatus(reason, startError) {
    if (!reason && !startError) return null;
    const error = startError || {
        message: "XR-DAP rejected the sampling plan",
        code: "XRDAP_UNSUPPORTED_PLAN",
        details: { reason }
    };
    return {
        key: "live.xrdapFallbackOpenocd",
        severity: "info",
        diagnostic: serializeError(error)
    };
}

function deliverRawSampleFrames(controller, frames, consumers) {
    if (!Array.isArray(frames) || !frames.length) return;
    const types = controller.cachedConsumerTypes();
    const graphNames = consumers && new Set(consumers.graphNames);
    const sidebarNames = consumers && new Set(consumers.sidebarNames);
    const lastFrame = frames[frames.length - 1];
    let maxFrameT = -Infinity;
    for (const frame of frames) if (Number.isFinite(frame.t) && frame.t > maxFrameT) maxFrameT = frame.t;
    if (Number.isFinite(maxFrameT)) controller.host._historyFeed?.noteSampleTime?.(maxFrameT);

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
        let lastDecodedT = null;
        let entryMaxT = -Infinity;

        for (const frame of frames) {
            const t = frame.t;
            if (entry.historyClearedAt !== undefined && t <= entry.historyClearedAt) continue;
            const rawSamples = frame.samples.filter(
                (sample) => sample.graph !== false && (!graphNames || graphNames.has(sample.name))
            );
            if (!rawSamples.length) continue;
            if (Number.isFinite(t) && t > entryMaxT) entryMaxT = t;
            const decoded = controller.host._liveWatchService.decodeConsumerSamples(
                rawSamples,
                t,
                graphTypeMap,
                compMap,
                entry.latestSamples
            );
            if (decoded.scalarSamples.length || decoded.compositeSamples.length) {
                lastDecoded = decoded;
                lastDecodedT = t;
            }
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

        if (Number.isFinite(entryMaxT)) controller.host._historyFeed?.noteSampleTime?.(entryMaxT, entry);
        if (entry.ready && lastDecoded) {
            controller._postWebviewBatch(entry, lastDecoded.scalarSamples, lastDecoded.compositeSamples, lastDecodedT);
        }
        if (historyBatch.length && controller.host._chartHistory && !entry.archiveOnly) {
            controller.host._historyFeed.queueAppend(entry, historyBatch, lastFrame.t);
        }
        if (archiveRows.length) {
            controller.host._samplingArchive.appendFrames(archiveRows, scope);
        }
    }

    if (!sidebarNames || sidebarNames.size > 0) {
        const latest = new Map();
        for (let i = frames.length - 1; i >= 0 && (!sidebarNames || latest.size < sidebarNames.size); i--) {
            for (const sample of frames[i].samples) {
                if (
                    sample.sidebar !== false &&
                    (!sidebarNames || sidebarNames.has(sample.name)) &&
                    !latest.has(sample.name)
                )
                    latest.set(sample.name, { ...sample, t: frames[i].t });
            }
        }
        const sidebarRaw = [...latest.values()];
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

function applyXrDapStatusFields(status, stats, session, fallbackIntervalMs) {
    if (stats?.backend !== "xrdap" && session?.options?.backend !== "xrdap") return;
    status.backend = "xrdap";
    status.canWrite = status.canWrite && stats?.canWrite === true;
    status.targetIntervalMs = stats?.targetIntervalMs ?? fallbackIntervalMs;
    status.xrdapFrameHz = stats?.xrdapFrameHz ?? 0;
    status.xrdapFailedReads = stats?.xrdapFailedReads ?? 0;
    status.xrdapReadRecovery = stats?.xrdapReadRecovery ?? null;
    status.xrdapClockFallback = stats?.xrdapClockFallback ?? null;
    status.xrdapDroppedFrames = stats?.xrdapDroppedFrames ?? 0;
    status.xrdapSkippedTicks = stats?.xrdapSkippedTicks ?? 0;
    status.xrdapFailedValues = stats?.xrdapFailedValues ?? 0;
    status.xrdapBacklogBytes = stats?.xrdapBacklogBytes ?? 0;
    status.xrdapRingBytes = stats?.xrdapRingBytes ?? 0;
    status.xrdapMaxItems = stats?.xrdapMaxItems ?? MAX_XRDAP_ITEMS;
    status.xrdapOverflowCount = stats?.xrdapOverflowCount ?? 0;
}

function xrdapChartTelemetry(status) {
    if (status?.backend !== "xrdap") return {};
    return {
        backend: status.backend,
        targetIntervalMs: status.targetIntervalMs,
        xrdapDroppedFrames: status.xrdapDroppedFrames,
        xrdapSkippedTicks: status.xrdapSkippedTicks,
        xrdapFailedValues: status.xrdapFailedValues,
        xrdapBacklogBytes: status.xrdapBacklogBytes,
        xrdapRingBytes: status.xrdapRingBytes,
        xrdapMaxItems: status.xrdapMaxItems,
        xrdapOverflowCount: status.xrdapOverflowCount
    };
}

module.exports = {
    XRDAP_SAMPLING_LIMITS,
    applyXrDapStatusFields,
    xrdapChartTelemetry,
    canFallbackXrDap,
    xrDapSessionConfig,
    prepareXrDapConnection,
    selectXrDapSessionConfig,
    validateXrDapSpec,
    nativeOnlyXrDapSpec,
    hasConnectedXrDapProbe,
    canKeepXrDapSession,
    canUpgradeToXrDapSession,
    xrdapFallbackStatus,
    deliverRawSampleFrames
};
