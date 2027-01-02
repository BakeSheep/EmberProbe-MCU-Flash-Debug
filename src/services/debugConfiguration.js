"use strict";

const fs = require("fs");
const path = require("path");
const { performance } = require("perf_hooks");
const { normalizeRtos, normalizeTargetSelection } = require("../hardware/openocdLaunch");
const { resolvePrettyPrinting } = require("./prettyPrinting");
const { normalizeDebugImages } = require("./debugImages");
const { normalizeExternalConfiguration } = require("./externalDebugService");

function isSupportedDebugSession(session) {
    return session?.type === "emberprobe";
}

// launch.json wins whenever the key carries a value, including an explicit empty string that turns
// RTOS awareness off. Only undefined/null count as absent and fall back to the workspace setting.
// A truthy || chain cannot express that, so the presence check is spelled out.
function resolveRtos(launch, configured) {
    const explicit = Object.hasOwn(launch || {}, "rtos") && launch.rtos !== undefined && launch.rtos !== null;
    return normalizeRtos(explicit ? launch.rtos : configured);
}

/** @returns {{servertype: string, serverpath?: string, serverGroup?: string, numberOfProcessors?: number, targetProcessor?: number, targetName?: string}} */
function normalizeDebugServerOptions(config = {}, internal = false, router = null) {
    const externalBackend = router?.findExternalBackendForConfiguration?.(config);
    if (externalBackend?.facets?.debug?.normalizeConfiguration) {
        return externalBackend.facets.debug.normalizeConfiguration(config, internal);
    }
    const servertype = config.servertype ?? "openocd";
    if (servertype === "external") return normalizeExternalConfiguration(config, internal);
    if (servertype !== "openocd")
        throw Object.assign(new Error(`Unsupported EmberProbe server: ${servertype}`), {
            code: "DEBUG_SERVER_UNSUPPORTED"
        });
    if (
        config.serverpath !== undefined &&
        (typeof config.serverpath !== "string" || !config.serverpath.trim() || /[\x00-\x1f]/.test(config.serverpath))
    )
        throw Object.assign(new Error("serverpath must name an OpenOCD executable"), {
            code: "DEBUG_SERVER_PATH_INVALID"
        });
    const selection = normalizeTargetSelection(config);
    if (
        config.serverGroup !== undefined &&
        (typeof config.serverGroup !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(config.serverGroup) ||
            !selection.numberOfProcessors ||
            selection.numberOfProcessors < 2)
    )
        throw Object.assign(
            new Error("serverGroup requires an identifier and an explicit multi-target processor count"),
            {
                code: "DEBUG_GROUP_INVALID"
            }
        );
    return {
        servertype,
        ...(config.serverpath === undefined ? {} : { serverpath: config.serverpath.trim() }),
        ...selection,
        ...(config.serverGroup === undefined ? {} : { serverGroup: config.serverGroup })
    };
}

// Managed launch phases the extension completes before the adapter starts GDB, in order.
const STARTUP_PHASES = ["tools", "openocd", "warmup", "prepare", "preflight", "server"];

// Durations only, like the adapter's launch trace: no paths or probe identities reach the Debug Console.
function startupTrace(now = () => performance.now(), clock = Date.now) {
    const startedAt = clock();
    const phases = {};
    let mark = now();
    return {
        phase: (name) => {
            const at = now();
            phases[name] = Math.round(at - mark);
            mark = at;
        },
        finish: (gdbWarmup) => ({ startedAt, phases: { ...phases }, ...(gdbWarmup ? { gdbWarmup } : {}) })
    };
}

// The adapter receives the trace through its launch arguments, so only known phases and integers pass.
function normalizeStartupTrace(value) {
    if (!value || typeof value !== "object" || !Number.isSafeInteger(value.startedAt) || value.startedAt <= 0)
        return null;
    const phases = {};
    for (const name of STARTUP_PHASES) {
        const duration = value.phases?.[name];
        if (Number.isSafeInteger(duration) && duration >= 0) phases[name] = duration;
    }
    const warmup = value.gdbWarmup;
    const gdbWarmup =
        warmup &&
        ["ready", "failed", "pending", "notStarted"].includes(warmup.state) &&
        Number.isSafeInteger(warmup.durationMs) &&
        warmup.durationMs >= 0
            ? { state: warmup.state, durationMs: warmup.durationMs }
            : null;
    return { startedAt: value.startedAt, phases, ...(gdbWarmup ? { gdbWarmup } : {}) };
}

function validateDebugConfiguration(config, folder, router = null) {
    if (!folder) throw new Error("Open a workspace folder before debugging");
    if (!["launch", "attach"].includes(config.request)) throw new Error("Use launch or attach for EmberProbe");
    const result = { ...config };
    Object.assign(result, normalizeDebugServerOptions(result, false, router));
    const pretty = resolvePrettyPrinting(
        result,
        {},
        result.cwd ? path.resolve(folder.uri.fsPath, result.cwd) : folder.uri.fsPath
    );
    // Preserve absent keys so workspace settings can still apply during managed startup.
    if (result.prettyPrinterFiles !== undefined) result.prettyPrinterFiles = pretty.prettyPrinterFiles;
    if (result.executable) {
        result.executable = path.resolve(folder.uri.fsPath, result.executable);
        if (!fs.statSync(result.executable).isFile()) throw new Error("Debug executable must be an ELF file");
    }
    if (result.cwd) {
        result.cwd = path.resolve(folder.uri.fsPath, result.cwd);
        if (!fs.statSync(result.cwd).isDirectory()) throw new Error("Debug cwd must be a directory");
    }
    if (result.serverpath && /[/\\]/.test(result.serverpath))
        result.serverpath = path.resolve(result.cwd || folder.uri.fsPath, result.serverpath);
    Object.assign(result, normalizeDebugImages(result, result.cwd || folder.uri.fsPath));
    if (result.runToEntryPoint !== undefined && typeof result.runToEntryPoint !== "string")
        throw new Error("runToEntryPoint must be a string");
    if (result.postDownloadReset !== undefined && typeof result.postDownloadReset !== "boolean")
        throw new Error("postDownloadReset must be a boolean");
    if (
        result.entryBreakpointType !== undefined &&
        !["auto", "hardware", "software"].includes(result.entryBreakpointType)
    )
        throw new Error("entryBreakpointType must be auto, hardware, or software");
    // Keep null absent so resolveRtos can fall back to the workspace setting.
    if (result.rtos !== undefined && result.rtos !== null) result.rtos = normalizeRtos(result.rtos);
    if (
        result.sourceFileMap !== undefined &&
        (!result.sourceFileMap ||
            Array.isArray(result.sourceFileMap) ||
            typeof result.sourceFileMap !== "object" ||
            Object.values(result.sourceFileMap).some((value) => typeof value !== "string"))
    )
        throw new Error("sourceFileMap must map source prefixes to local paths");
    if (!router?.findExternalBackendForConfiguration?.(result) && result.servertype !== "external")
        delete result.gdbTarget;
    delete result.__emberprobeManagedToken;
    delete result.__emberprobeStartupTrace;
    delete result.__emberprobeDownloadSpeedKhz;
    delete result.__emberprobeExplicitDownloadSpeed;
    delete result.__emberprobeAllowHighRtt;
    delete result.__emberprobeBackendKind;
    delete result.__emberprobeFlashBounds;
    delete result.__emberprobeRamImage;
    delete result.__emberprobeNativeDebug;
    delete result.__emberprobeNativeElfSha256;
    delete result.__emberprobeCapabilities;
    return result;
}

module.exports = {
    isSupportedDebugSession,
    validateDebugConfiguration,
    resolveRtos,
    normalizeDebugServerOptions,
    startupTrace,
    normalizeStartupTrace,
    STARTUP_PHASES
};
