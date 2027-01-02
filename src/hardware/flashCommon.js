"use strict";
const { inspectElf } = require("../elfFile");
const fs = require("fs");
const { canonicalFileSync } = require("../fileIdentity");
const { detectProbe, probeFromText } = require("./probeDetection");
const {
    discoverTargetConfigs,
    isSafeCfgPath,
    matchesOpenOcdExecutable,
    resolveExecutablePath,
    resolveOpenOcdLaunch,
    normalizeTransport
} = require("./openocdLaunch");
const path = require("path");
const { spawn } = require("child_process");
const { call, diagnosticForError } = require("../agent/client");
const { MIN_OPENOCD_VERSION, parseVersion: parseOpenOcdVersion, checkCompatibility } = require("./openocdPolicy");
const { normalizeProbeSerial, normalizeAdapterSpeed } = require("./probeConnection");
const { prepareProbeConnection } = require("./probePreflight");
const { isTcpBackend } = require("./probeSpeedPolicy");
const { assertFlashTarget, flashBridgeTimeoutMs } = require("./openocdFlash");
const { listProbes } = require("./probeInventory");
const targets = require("./targetDetection");
const { normalizeNativeFlashChip, nativeFlashOptionsMatch, nativeFlashSpeed } = require("./native-flash-options");

// Reads the EmberProbe configuration. A failed config.get is not swallowed: it returns a structured diagnostic so the
// preflight records why it degraded, with the original error code and details; callers can still fall back to explicit
// arguments or detection.
async function getEmberProbeConfig(workspace, bridgeCall = call) {
    try {
        return { config: await bridgeCall(workspace, "config.get", { resolveOpenOcd: true }), diagnostic: null };
    } catch (error) {
        return { config: null, diagnostic: diagnosticForError(error, { operation: "config.get" }) };
    }
}

// The Bridge resolves automatic selections against the current workspace binding.
function probeSerialOverride(result) {
    return ["explicit", "config"].includes(result.sources?.probeSerial) ? result.probeSerial : undefined;
}

function flashRequest(result) {
    return {
        ...(result.backend ? { backend: result.backend } : {}),
        elf: result.elf,
        elfSha256: result.elfSha256,
        target: result.target,
        probe: result.probe,
        openocd: result.openocd,
        transport: result.transport,
        probeSerial: probeSerialOverride(result),
        adapterSpeedKhz: result.adapterSpeedKhz
    };
}

function isSafeNonScriptIdentifier(value) {
    return typeof value === "string" && value.trim().length > 0 && !/[\x00-\x1f\x7f\r\n;`$]/.test(value);
}

function safeFlashPlan(result) {
    if (!result || typeof result !== "object") return false;
    if (result.usesOpenOcdScripts === false) {
        return (
            isSafeNonScriptIdentifier(result.target) &&
            (!result.probe || isSafeNonScriptIdentifier(String(result.probe)))
        );
    }
    return isSafeCfgPath(result.target) && isSafeCfgPath(result.probe);
}

async function nativePreflight(root, config, options) {
    const notes = [];
    const diagnostics = [];
    const target = normalizeNativeFlashChip(config.probeRsChip, Boolean(config.probeRsTargetDescription));
    const probe = config.debugger;
    const selection = config.selectedProbe;
    if (config.flashUnavailable) {
        notes.push(config.flashUnavailable.message);
        diagnostics.push(
            diagnosticForError(Object.assign(new Error(config.flashUnavailable.message), config.flashUnavailable), {
                operation: "flash.authorize"
            })
        );
    }
    const overrideSerial = options["probe-serial"];
    const speed = options["adapter-speed-khz"];
    try {
        if (
            !nativeFlashOptionsMatch(
                config,
                {
                    ...options,
                    adapterSpeedKhz: speed === undefined ? undefined : normalizeAdapterSpeed(speed)
                },
                selection?.family
            )
        )
            notes.push("Use the workspace's selected MCU, USB probe, SWD transport and speed for probe-rs Flash.");
        if (!selection?.probeSerial || selection.source !== "user" || selection.probe !== probe)
            notes.push("Select the configured USB probe with a verified serial in EmberProbe.");
        else if (
            overrideSerial !== undefined &&
            normalizeProbeSerial(overrideSerial, selection.family) !==
                normalizeProbeSerial(selection.probeSerial, selection.family)
        )
            notes.push("Use the USB serial selected in EmberProbe for probe-rs Flash.");
    } catch (error) {
        notes.push(error.message);
    }
    let inspected;
    const file = options.elf || config.elf;
    try {
        if (!file) throw new Error("Select an ELF in EmberProbe or pass elf.");
        inspected = await inspectElf(path.resolve(root, file));
    } catch (error) {
        diagnostics.push(diagnosticForError(error, { operation: "elf.read" }));
        notes.push(error.message);
    }
    return {
        workspace: root,
        backend: "probe-rs",
        usesOpenOcdScripts: false,
        target,
        probe,
        elf: inspected?.path,
        elfSha256: inspected?.sha256,
        elfMtimeUtc: inspected ? new Date(inspected.mtimeMs).toISOString() : "",
        transport: "swd",
        probeSerial: overrideSerial ?? selection?.probeSerial,
        adapterSpeedKhz: nativeFlashSpeed(config, selection?.family),
        ready: !!(target && probe && inspected && !notes.length),
        sources: { probeSerial: options["probe-serial"] === undefined ? "config" : "explicit" },
        notes,
        diagnostics
    };
}

// Depth-first walk of workspace files, skipping ignored and unreadable directories. Extensions are compared in lower
// case so FIRMWARE.ELF is found on case-sensitive file systems.
function walkFiles(root, accept, ignored = targets.ELF_IGNORED_DIRS) {
    const files = [];
    const visit = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!ignored.includes(entry.name) && !entry.name.startsWith(".emberprobe-cubemx-")) visit(full);
            } else if (entry.isFile() && accept(entry.name)) files.push(full);
        }
    };
    visit(root);
    return files;
}

function readElfHeader(file) {
    const handle = fs.openSync(file, "r");
    try {
        const header = Buffer.alloc(20);
        return header.subarray(0, fs.readSync(handle, header, 0, header.length, 0));
    } finally {
        fs.closeSync(handle);
    }
}

// Uses the extension's auto-detection rules: only ELF images (including Keil .axf / IAR .out), rejecting images whose
// architecture contradicts the target, preferring images inside the project directory, then by modification time.
function findNewestElf(root, options = {}) {
    const images = [];
    for (const file of walkFiles(root, targets.isElfCandidateName)) {
        try {
            const stats = fs.statSync(file);
            const info = stats.isFile() && targets.elfHeaderInfo(readElfHeader(file));
            if (info) images.push({ file, mtimeMs: stats.mtimeMs, arch: info.arch });
        } catch {}
    }
    return targets.chooseElf(images, options).elf;
}

function inferTargetDetails(root) {
    const files = targets.orderProjectFiles(
        walkFiles(root, (name) => targets.sourcePriority(name) >= 0, targets.PROJECT_IGNORED_DIRS)
    );
    const entries = [];
    for (const file of files) {
        try {
            if (fs.statSync(file).size > targets.MAX_PROJECT_FILE_BYTES) continue;
            entries.push({ file, text: fs.readFileSync(file, "utf8") });
        } catch {}
    }
    return targets.resolveTarget(entries);
}

function checkOpenOcdVersion(version) {
    const { compatible, reason, minimumVersion } = checkCompatibility(version);
    return { compatible, reason, minimumVersion };
}

function probeOpenOcdCompatibility(executable, timeoutMs = 5000, spawnProcess = spawn) {
    let binary;
    try {
        binary = resolveExecutablePath(executable);
    } catch (error) {
        return Promise.resolve({
            found: false,
            path: executable,
            version: "",
            compatible: false,
            minimumVersion: MIN_OPENOCD_VERSION,
            error: error.message,
            code: error.code
        });
    }
    return new Promise((resolve) => {
        let child;
        try {
            child = spawnProcess(binary, ["--version"], { windowsHide: true, shell: false });
        } catch (error) {
            resolve({
                found: false,
                path: binary,
                version: "",
                compatible: false,
                minimumVersion: MIN_OPENOCD_VERSION,
                error: error.message
            });
            return;
        }
        let output = "";
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => {
            try {
                child.kill();
            } catch {
                /* already exited */
            }
            finish({
                found: false,
                path: binary,
                version: "",
                compatible: false,
                minimumVersion: MIN_OPENOCD_VERSION,
                error: "OpenOCD version check timed out"
            });
        }, timeoutMs);
        child.stdout.on("data", (chunk) => {
            output += chunk.toString();
        });
        child.stderr.on("data", (chunk) => {
            output += chunk.toString();
        });
        child.on("error", (error) =>
            finish({
                found: false,
                path: binary,
                version: "",
                compatible: false,
                minimumVersion: MIN_OPENOCD_VERSION,
                error: error.message
            })
        );
        child.on("close", () => {
            const version = parseOpenOcdVersion(output);
            const found = Boolean(version || /open on-chip debugger/i.test(output));
            finish({
                found,
                path: binary,
                version,
                ...checkOpenOcdVersion(version),
                error: found ? "" : "Executable output was not recognized as OpenOCD"
            });
        });
    });
}

async function openOcdPreflight(root, config, diagnostic, options, deps = {}) {
    const bridgeCall = deps.call || call;
    const checkCompatibilityFn = deps.checkOpenOcd || probeOpenOcdCompatibility;
    const probeInventoryFn = deps.listProbes || null;
    // diagnostics keeps the original config.get failure (code and details) even when degrading; sources records where
    // each field came from, so agents can tell explicit arguments, EmberProbe configuration and detection apart.
    const diagnostics = diagnostic ? [diagnostic] : [];
    const sources = { elf: "none", target: "none", probe: "none", openocd: "none" };
    const notes = [];
    let transport = normalizeTransport(options.transport ?? config?.transport ?? "auto");
    let probeSerial = normalizeProbeSerial(options["probe-serial"] ?? options.probeSerial ?? config?.probeSerial ?? "");
    const rawSpeed = options["adapter-speed-khz"] ?? options.adapterSpeedKhz;
    const adapterSpeedKhz = normalizeAdapterSpeed(rawSpeed ?? config?.adapterSpeedKhz ?? 0);
    sources.probeSerial =
        (options["probe-serial"] ?? options.probeSerial) !== undefined
            ? "explicit"
            : config?.probeSerial !== undefined
              ? "config"
              : "default";
    sources.adapterSpeedKhz =
        rawSpeed !== undefined ? "explicit" : config?.adapterSpeedKhz !== undefined ? "config" : "default";
    sources.transport =
        options.transport !== undefined ? "explicit" : config?.transport !== undefined ? "config" : "default";
    let candidates = [];
    let elf = "";
    if (options.elf) {
        elf = String(options.elf);
        sources.elf = "explicit";
    } else if (config && config.elf) {
        elf = String(config.elf);
        sources.elf = "config";
    }
    let target = "";
    if (options.target) {
        target = String(options.target);
        sources.target = "explicit";
    } else if (config && config.mcu) {
        target = String(config.mcu);
        sources.target = "config";
    }
    let probe = "";
    if (options.probe) {
        probe = String(options.probe);
        sources.probe = "explicit";
    } else if (config && config.debugger) {
        probe = String(config.debugger);
        sources.probe = "config";
    }
    let openocd;
    if (Object.hasOwn(config || {}, "resolvedOpenOcdPath")) {
        openocd = resolveExecutablePath(config.resolvedOpenOcdPath);
        sources.openocd = "config";
        let error;
        if (!openocd) {
            const configuredPath = String(config.openocdPath || "").trim();
            if (configuredPath && !/^openocd$/.test(configuredPath)) {
                try {
                    openocd = resolveExecutablePath(configuredPath);
                } catch (e) {
                    error = e;
                }
            }
            if (!openocd && !error) {
                error = Object.assign(new Error("The configured OpenOCD could not be prepared"), {
                    code: "OPENOCD_NOT_FOUND"
                });
            }
        } else if (options.openocd) {
            let matched = false;
            try {
                matched = matchesOpenOcdExecutable(options.openocd, config.openocdPath, openocd);
            } catch (e) {
                error = e;
            }
            if (!error && !matched) {
                error = Object.assign(new Error("Agent OpenOCD must match the configured executable"), {
                    code: "OPENOCD_EXECUTABLE_MISMATCH"
                });
            }
            if (error) openocd = "";
        }
        if (error) {
            diagnostics.push(diagnosticForError(error, { operation: "openocd.launch" }));
            notes.push(error.message);
        }
    } else if (options.openocd) {
        openocd = String(options.openocd);
        sources.openocd = "explicit";
    } else if (config && config.openocdPath) {
        openocd = String(config.openocdPath);
        sources.openocd = "config";
    } else if (!diagnostic) {
        openocd = "openocd";
        sources.openocd = "default";
    }
    if (!openocd && diagnostic) notes.push(diagnostic.error.message);
    if (elf && !path.isAbsolute(elf)) elf = path.resolve(root, elf);
    const inferred = !target || !elf ? inferTargetDetails(root) : null;
    if (!target) {
        target = inferred.target;
        if (!target && openocd && inferred.boardTarget && discoverTargetConfigs(openocd).includes(inferred.boardTarget))
            target = inferred.boardTarget;
        sources.target = target ? "auto" : "none";
        if (!target && inferred.candidates.length > 1)
            notes.push(`Multiple MCU targets detected (${inferred.candidates.join(", ")}). Specify target explicitly.`);
    }
    if (!elf) {
        elf = findNewestElf(root, { target, arch: target ? "" : inferred.arch, projectDir: inferred.projectDir });
        sources.elf = elf ? "auto" : "none";
    }
    if (!probe) {
        const detected = await detectProbe();
        probe = detected.probe;
        candidates = detected.candidates;
        sources.probe = probe ? "auto" : "none";
        notes.push(...detected.notes);
    }
    const openocdCheck = openocd ? await checkCompatibilityFn(openocd) : { compatible: false, version: "" };
    if (openocd && !openocdCheck.compatible) {
        const detected = openocdCheck.version ? ` ${openocdCheck.version}` : " with an unknown version";
        const action =
            process.platform === "win32"
                ? "Upgrade it or use EmberProbe's bundled xPack OpenOCD."
                : "Upgrade OpenOCD with your package manager and select the new executable.";
        notes.push(
            `OpenOCD${detected} is incompatible; EmberProbe requires ${MIN_OPENOCD_VERSION} or newer. ${action}`
        );
    }
    let elfMtimeUtc = "";
    let elfSha256 = "";
    if (elf) {
        try {
            elf = canonicalFileSync(elf);
            const stats = fs.statSync(elf);
            if (!stats.isFile())
                throw Object.assign(new Error("ELF path must be a file"), { code: "ELF_FILE_INVALID" });
            elfMtimeUtc = stats.mtime.toISOString();
            elfSha256 = (await inspectElf(elf)).sha256;
        } catch (error) {
            diagnostics.push(diagnosticForError(error, { operation: "elf.read" }));
            notes.push(`Cannot read ELF: ${error.message}`);
        }
    }
    let scriptsReady = false;
    let backendKind;
    if (openocd && target && probe) {
        try {
            const launch = resolveOpenOcdLaunch(openocd, probe, target, transport);
            if (options.program) assertFlashTarget(launch.executable, target);
            const connection = await prepareProbeConnection(
                {
                    openocd,
                    probe,
                    target,
                    transport,
                    probeSerial,
                    adapterSpeedKhz,
                    cmsisDapQuirk: config?.cmsisDapQuirk,
                    dapPowerDownOnExit: config?.dapPowerDownOnExit,
                    openocdFlashPreset: config?.openocdFlashPreset,
                    successfulConnection: config?.selectedProbe || config?.successfulConnection
                },
                {
                    listProbes: async (inventoryOptions) => {
                        if (probeInventoryFn) return probeInventoryFn(inventoryOptions);
                        if (config) {
                            try {
                                return await bridgeCall(root, "probe.list", inventoryOptions);
                            } catch {
                                /* Use OS metadata without Bridge. */
                            }
                        }
                        return listProbes(inventoryOptions);
                    }
                }
            );
            if (!probeSerial && connection.probeSerial) sources.probeSerial = "inventory";
            probeSerial = connection.probeSerial;
            transport = connection.transport;
            if (isTcpBackend(connection)) backendKind = "tcp";
            if (connection.selection) sources.transport = connection.selection.transport;
            notes.push(...connection.inventory.notes);
            scriptsReady = true;
        } catch (error) {
            diagnostics.push(diagnosticForError(error, { operation: "openocd.launch" }));
            notes.push(error.message);
        }
    }
    return {
        usesOpenOcdScripts: true,
        transport,
        probeSerial,
        adapterSpeedKhz,
        ...(backendKind ? { backendKind } : {}),
        probeCandidates: candidates,
        workspace: root,
        elf,
        elfSha256,
        elfMtimeUtc,
        target,
        probe,
        openocd,
        openocdVersion: openocdCheck.version,
        openocdCompatible: openocdCheck.compatible,
        minimumOpenocdVersion: MIN_OPENOCD_VERSION,
        ready: Boolean(elfSha256 && target && probe && scriptsReady && openocdCheck.compatible),
        notes,
        sources,
        diagnostics
    };
}

async function preflight(options, deps = {}) {
    const bridgeCall = deps.call || call;
    const root = fs.realpathSync(path.resolve(options.workspace));
    let config = null;
    let diagnostic = null;
    try {
        config = await bridgeCall(root, "config.get", {});
    } catch (error) {
        diagnostic = diagnosticForError(error, { operation: "config.get" });
    }
    if (config?.supportsFlashPlan === true) {
        const planParams = {
            workspace: root,
            ...(options.program !== undefined ? { program: options.program } : {}),
            ...(options.elf !== undefined ? { elf: options.elf } : {}),
            ...(options.target !== undefined ? { target: options.target } : {}),
            ...(options.probe !== undefined ? { probe: options.probe } : {}),
            ...(options.openocd !== undefined ? { openocd: options.openocd } : {}),
            ...(options.transport !== undefined ? { transport: options.transport } : {}),
            ...((options["probe-serial"] ?? options.probeSerial) !== undefined
                ? { probeSerial: options["probe-serial"] ?? options.probeSerial }
                : {}),
            ...((options["adapter-speed-khz"] ?? options.adapterSpeedKhz) !== undefined
                ? { adapterSpeedKhz: options["adapter-speed-khz"] ?? options.adapterSpeedKhz }
                : {})
        };
        return bridgeCall(root, "flash.plan", planParams);
    }
    if (config && !config.resolvedOpenOcdPath && !config.flashUnavailable) {
        ({ config, diagnostic } = await getEmberProbeConfig(root, bridgeCall));
    }
    if (config?.backend === "probe-rs") return nativePreflight(root, config, options);
    if (
        config &&
        (config.backendStatus?.usesOpenOcdEnvironment === false ||
            config.backendStatus?.hideDebuggerRow === true ||
            config.flashUnavailable)
    ) {
        const unavailable = config.flashUnavailable || {
            code: "BACKEND_UNSUPPORTED",
            message: `Flash preflight for backend ${config.backend || "unknown"} requires Bridge flash.plan support`
        };
        return {
            workspace: root,
            backend: config.backend || "",
            ready: false,
            notes: [unavailable.message],
            diagnostics: [
                diagnosticForError(Object.assign(new Error(unavailable.message), unavailable), {
                    operation: "flash.plan"
                })
            ]
        };
    }
    return openOcdPreflight(root, config, diagnostic, options, { call: bridgeCall });
}

module.exports = {
    getEmberProbeConfig,
    probeSerialOverride,
    flashBridgeTimeoutMs,
    flashRequest,
    safeFlashPlan,
    findNewestElf,
    inferTargetDetails,
    detectProbe,
    probeFromText,
    isSafeCfgPath,
    resolveExecutablePath,
    parseOpenOcdVersion,
    checkOpenOcdVersion,
    probeOpenOcdCompatibility,
    resolveOpenOcdLaunch,
    nativePreflight,
    openOcdPreflight,
    preflight,
    MIN_OPENOCD_VERSION
};
