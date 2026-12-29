"use strict";

const fs = require("fs");
const { boardArch } = require("./boardFlash");
const { relocatedTarget } = require("./targetDetection");
const net = require("net");
const path = require("path");
const {
    normalizeProbeSerial,
    normalizeAdapterSpeed,
    normalizeCmsisDapQuirk,
    normalizeDapPowerDownOnExit,
    OPENOCD_FLASH_PRESETS,
    normalizeOpenOcdFlashPreset,
    openOcdFlashPresetArgs,
    probeFamily
} = require("./probeConnection");
const { leavesDirectory } = require("../fileIdentity");

function normalizeTransport(value = "auto") {
    if (!["auto", "swd", "jtag", "hla_swd", "hla_jtag"].includes(value)) {
        throw Object.assign(new Error(`Unsupported OpenOCD transport: ${value}`), {
            code: "OPENOCD_TRANSPORT_INVALID"
        });
    }
    return value;
}

// Cortex-Debug 1.12.1 lists these OpenOCD names, plus "none" so a workspace can explicitly opt out
// even when the target .cfg already sets -rtos. The bundled xPack OpenOCD 0.12.0-7 also compiles
// hwthread and rtkernel; both are deliberately withheld because hwthread reports a single unnamed
// thread and rtkernel is RTEMS-only, so either looks like a bug when picked by accident.
// Names are case-sensitive: OpenOCD compares them with strcmp, so never lowercase the input.
const OPENOCD_RTOS_NAMES = Object.freeze([
    "auto",
    "none",
    "FreeRTOS",
    "ThreadX",
    "chibios",
    "Chromium-EC",
    "eCos",
    "embKernel",
    "linux",
    "mqx",
    "nuttx",
    "RIOT",
    "uCOS-III",
    "Zephyr"
]);

function normalizeRtos(value = "") {
    if (value === undefined || value === null) return "";
    const name = typeof value === "string" ? value.trim() : String(value);
    // An empty value turns RTOS awareness off, which is distinct from "none" (tell OpenOCD
    // explicitly). Anything else must be an allow-listed name; non-strings never are.
    if (name === "" && typeof value === "string") return "";
    if (!OPENOCD_RTOS_NAMES.includes(name)) {
        // A bare ${name} renders as nothing for values such as [], which reads as a broken sentence.
        const shown = name ? `"${name}"` : `${JSON.stringify(value)} (normalizes to an empty name)`;
        throw Object.assign(
            new Error(`Unsupported OpenOCD RTOS: ${shown}. Expected one of: ${OPENOCD_RTOS_NAMES.join(", ")}`),
            { code: "OPENOCD_RTOS_INVALID" }
        );
    }
    return name;
}

// OpenOCD needs -rtos on the *current* target after the target config is loaded and before init,
// which is what Cortex-Debug's CDRTOSConfigure does. Unlike Cortex-Debug this raises a Tcl error
// instead of logging to stderr, so OpenOCD exits non-zero and the caller's existing startup
// cleanup reports the failure instead of silently degrading to a non-RTOS session.
// The interpolated name is normalizeRtos's return value, so it can only be an allow-listed member
// matching /^[A-Za-z0-9-]+$/ -- no Tcl metacharacter can reach the command string.
function buildOpenOcdRtosArgs(rtos, allTargets = false) {
    const name = normalizeRtos(rtos);
    if (!name) return [];
    if (allTargets)
        return ["-c", `foreach _ep_rtos_target [target names] { $_ep_rtos_target configure -rtos ${name} }`];
    return [
        "-c",
        `set _ep_rtos_target ""; catch { set _ep_rtos_target [target current] }; ` +
            `if { $_ep_rtos_target eq "" } { error "EmberProbe: no current target to configure for RTOS ${name}" }; ` +
            `$_ep_rtos_target configure -rtos ${name}`
    ];
}

// A core is an OpenOCD target, not an RTOS thread. Keep absent fields absent so
// existing single-target launches retain their command stream.
/** @returns {{numberOfProcessors?: number, targetProcessor?: number, targetName?: string}} */
function normalizeTargetSelection(config = {}) {
    const keys = ["numberOfProcessors", "targetProcessor", "targetName"];
    if (keys.every((key) => config[key] === undefined)) return {};
    const count = config.numberOfProcessors ?? 1;
    const core = config.targetProcessor ?? 0;
    if (!Number.isInteger(count) || count < 1 || count > 32 || !Number.isInteger(core) || core < 0 || core >= count)
        throw Object.assign(new Error("OpenOCD core selection requires 1..32 processors and an in-range core index"), {
            code: "OPENOCD_TARGET_INVALID"
        });
    const name = config.targetName;
    if (name !== undefined && (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(name)))
        throw Object.assign(new Error("targetName must be an OpenOCD target identifier"), {
            code: "OPENOCD_TARGET_INVALID"
        });
    return { numberOfProcessors: count, targetProcessor: core, ...(name === undefined ? {} : { targetName: name }) };
}

function buildOpenOcdTargetArgs(config, ports) {
    const selection = normalizeTargetSelection(config);
    if (!selection.numberOfProcessors) return [];
    const { numberOfProcessors: count, targetProcessor: core, targetName: name } = selection;
    if (
        !Array.isArray(ports) ||
        ports.length !== count ||
        new Set(ports).size !== count ||
        ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)
    )
        throw Object.assign(new Error("Each OpenOCD target requires a distinct GDB port"), {
            code: "OPENOCD_TARGET_PORT_INVALID"
        });
    return [
        "-c",
        "set _ep_core_targets [target names]; " +
            `if { [llength $_ep_core_targets] != ${count} } { error "EmberProbe: configured processor count does not match OpenOCD targets" }; ` +
            (name
                ? `if { [lindex $_ep_core_targets ${core}] ne "${name}" } { error "EmberProbe: targetName does not match targetProcessor" }; `
                : "") +
            ports.map((port, index) => `[lindex $_ep_core_targets ${index}] configure -gdb-port ${port}; `).join("") +
            `targets [lindex $_ep_core_targets ${core}]`
    ];
}

const CMSIS_DAP_TCP_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

function normalizeCmsisDapTcp(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== "object" || Array.isArray(value)) {
        throw Object.assign(new Error("CMSIS-DAP TCP target must be an object with host and port"), {
            code: "OPENOCD_TCP_INVALID"
        });
    }
    const host = typeof value.host === "string" ? value.host.trim() : "";
    if (!host || (!net.isIP(host) && !CMSIS_DAP_TCP_HOST_RE.test(host))) {
        throw Object.assign(new Error(`Invalid CMSIS-DAP TCP host: ${value.host}`), {
            code: "OPENOCD_TCP_INVALID"
        });
    }
    const port = Number(value.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw Object.assign(new Error(`Invalid CMSIS-DAP TCP port: ${value.port}`), {
            code: "OPENOCD_TCP_INVALID"
        });
    }
    let minTimeoutMs;
    if (value.minTimeoutMs !== undefined && value.minTimeoutMs !== null) {
        const parsed = Number(value.minTimeoutMs);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 60000) {
            throw Object.assign(new Error(`Invalid CMSIS-DAP TCP min_timeout: ${value.minTimeoutMs}`), {
                code: "OPENOCD_TCP_INVALID"
            });
        }
        minTimeoutMs = parsed;
    }
    return { host, port, ...(minTimeoutMs ? { minTimeoutMs } : {}) };
}

function normalizeResetConfig(value = "") {
    if (value === undefined || value === null || value === "") return "";
    if (value === "none") return "none";
    throw Object.assign(new Error(`Unsupported OpenOCD reset_config: ${value}`), {
        code: "OPENOCD_RESET_CONFIG_INVALID"
    });
}

function isTcpInterfacePath(probePath) {
    const normalized = String(probePath || "").replace(/\\/g, "/");
    if (!normalized) return false;
    const base = path.posix.basename(normalized);
    return /tcp/i.test(base) && /\.cfg$/i.test(base);
}

/**
 * @param {Record<string, any>} [connection]
 * @param {{ probePath?: string } | null} [launch]
 */
function isVerifiedBridgedTcp(connection = {}, launch = null) {
    if (!connection || typeof connection !== "object" || !connection.cmsisDapTcp) return false;
    let tcp;
    try {
        tcp = normalizeCmsisDapTcp(connection.cmsisDapTcp);
    } catch {
        return false;
    }
    if (!tcp) return false;
    // KittyLink and other in-process bridges attach an explicit CMSIS-DAP TCP backend to the
    // stock cmsis-dap.cfg interface script. The marker is internal rather than a user setting.
    if (connection.bridgedTcp === true) return true;
    if (connection.adapterBackend === "tcp") return true;
    const probePath = String(launch?.probePath || connection.probe || "").replace(/\\/g, "/");
    if (probePath) return isTcpInterfacePath(probePath);
    const family = probeFamily(connection);
    if (family && family !== "cmsis-dap") return false;
    return connection.backendKind === "tcp" || connection.bridgedTcp === true;
}

/**
 * @param {Record<string, any>} [connection]
 * @param {{ probePath?: string } | null} [launch]
 */
function isTcpPeekDrainContext(connection = {}, launch = null) {
    if (isVerifiedBridgedTcp(connection, launch)) return true;
    const probePath = String(launch?.probePath || connection?.probe || "").replace(/\\/g, "/");
    return isTcpInterfacePath(probePath);
}

function buildOpenOcdConfigArgs(launch, transport = "auto", connection = {}) {
    normalizeTransport(transport);
    const family =
        probeFamily(connection) || probeFamily({ probe: String(launch?.probePath || "").replace(/\\/g, "/") });
    const serial = normalizeProbeSerial(connection.adapterSerial ?? connection.probeSerial, family);
    const speed = normalizeAdapterSpeed(connection.adapterSpeedKhz);
    const cmsisDapQuirk = normalizeCmsisDapQuirk(connection.cmsisDapQuirk);
    const dapPowerDownOnExit = normalizeDapPowerDownOnExit(connection.dapPowerDownOnExit);
    const openocdFlashPreset = normalizeOpenOcdFlashPreset(connection.openocdFlashPreset);
    const targetRel =
        launch?.scriptsRoot && launch?.targetPath
            ? path.relative(path.join(launch.scriptsRoot, "target"), launch.targetPath).split(path.sep).join("/")
            : String(connection.target || "");
    const presetArgs = openOcdFlashPresetArgs(openocdFlashPreset, targetRel);
    const cmsisDapTcp = normalizeCmsisDapTcp(connection.cmsisDapTcp);
    const resetConfig = normalizeResetConfig(connection.resetConfig);
    const verifiedBridgedTcp = Boolean(cmsisDapTcp) && isVerifiedBridgedTcp(connection, launch);
    const explicitTcpBackend = connection.bridgedTcp === true || connection.adapterBackend === "tcp";
    return [
        "-s",
        launch.scriptsRoot,
        "-f",
        launch.probePath,
        ...(verifiedBridgedTcp
            ? [
                  ...(explicitTcpBackend ? ["-c", "cmsis-dap backend tcp"] : []),
                  "-c",
                  `cmsis-dap tcp host ${cmsisDapTcp.host}`,
                  "-c",
                  `cmsis-dap tcp port ${cmsisDapTcp.port}`,
                  ...(cmsisDapTcp.minTimeoutMs ? ["-c", `cmsis-dap tcp min_timeout ${cmsisDapTcp.minTimeoutMs}`] : [])
              ]
            : []),
        // Set by the probe preflight only for a CMSIS-DAP that the interface script leaves on its automatic backend.
        ...(connection.adapterBackend === "hid" ? ["-c", "cmsis-dap backend hid"] : []),
        ...(family === "cmsis-dap" && cmsisDapQuirk !== "auto" ? ["-c", `cmsis-dap quirk ${cmsisDapQuirk}`] : []),
        ...(serial ? ["-c", `adapter serial ${serial.includes(" ") ? JSON.stringify(serial) : serial}`] : []),
        ...(transport === "auto" ? [] : ["-c", `transport select ${transport}`]),
        ...presetArgs,
        "-f",
        launch.targetPath,
        ...(dapPowerDownOnExit
            ? [
                  "-c",
                  "if {[llength [info commands dap]]} { foreach _ep_dap [dap names] { catch { $_ep_dap configure -power-down-on-exit } } }"
              ]
            : []),
        ...(verifiedBridgedTcp && resetConfig ? ["-c", `reset_config ${resetConfig}`] : []),
        ...(speed
            ? [
                  "-c",
                  `adapter speed ${speed}`,
                  "-c",
                  // Target reset scripts may change speed later. Cap those requests without replacing
                  // their PLL, watchdog, reset or Flash setup. This wrapper exists only in this process.
                  `proc _ep_speed_event {script} { local proc adapter {args} { ` +
                      `if {[llength $args] == 2 && [lindex $args 0] eq "speed" && ` +
                      `[string is integer -strict [lindex $args 1]] && [lindex $args 1] > ${speed}} { ` +
                      `set args [list speed ${speed}] }; upcall adapter {*}$args }; uplevel 1 $script }; ` +
                      `foreach _ep_speed_target [target names] { foreach _ep_speed_name { ` +
                      `reset-start reset-init reset-end reset-assert-pre reset-assert-post reset-deassert-pre reset-deassert-post } { ` +
                      `set _ep_speed_body [$_ep_speed_target cget -event $_ep_speed_name]; ` +
                      `if {$_ep_speed_body ne ""} { $_ep_speed_target configure -event $_ep_speed_name ` +
                      `[list _ep_speed_event $_ep_speed_body] } } }`
              ]
            : [])
    ];
}

function buildOpenOcdOneShotArgs(launch, transport = "auto", connection = {}, commands = []) {
    return [
        ...buildOpenOcdConfigArgs(launch, transport, connection),
        "-c",
        "bindto 127.0.0.1",
        "-c",
        "tcl_port disabled",
        "-c",
        "gdb_port disabled",
        "-c",
        "telnet_port disabled",
        ...commands.flatMap((command) => ["-c", command])
    ];
}

function assertNativeExecutable(file) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
        throw Object.assign(new Error("Select the actual OpenOCD executable, not a .cmd/.bat wrapper"), {
            code: "OPENOCD_EXECUTABLE_UNSUPPORTED"
        });
    }
}

// OpenOCD accepts configuration paths relative to its scripts directory.
// Allow vendor subdirectories (for example geehy/apm32f4x.cfg), while rejecting
// absolute paths, Windows separators, control characters and path traversal.
function isSafeCfgPath(value) {
    if (typeof value !== "string" || !value.endsWith(".cfg") || value.includes("\\")) return false;
    if (value.startsWith("/") || /[\x00-\x1f:]/.test(value)) return false;
    const parts = value.split("/");
    return parts.length > 0 && parts.every((part) => part && part !== "." && part !== "..");
}

function normalizeDriveLetter(filePath) {
    return process.platform === "win32" ? String(filePath || "").replace(/^[a-z]:/, (d) => d.toUpperCase()) : filePath;
}

function resolveExecutablePath(executable) {
    const configured = String(executable || "").trim();
    if (!configured) return "";
    assertNativeExecutable(configured);
    if (configured.includes("/") || configured.includes("\\")) {
        const absolute = normalizeDriveLetter(path.resolve(configured));
        try {
            const canonical = normalizeDriveLetter(fs.realpathSync(absolute));
            assertNativeExecutable(canonical);
            return canonical;
        } catch (error) {
            if (error.code === "OPENOCD_EXECUTABLE_UNSUPPORTED") throw error;
            return absolute;
        }
    }
    const pathEntries = String(process.env.PATH || "")
        .split(path.delimiter)
        .filter(Boolean);
    const extensions =
        process.platform === "win32"
            ? String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
                  .split(";")
                  .filter(Boolean)
            : [""];
    for (const entry of pathEntries) {
        for (const extension of extensions) {
            const candidate = path.join(
                entry,
                process.platform === "win32" && !path.extname(configured)
                    ? configured + extension.toLowerCase()
                    : configured
            );
            try {
                fs.accessSync(candidate, fs.constants.X_OK);
                if (!fs.statSync(candidate).isFile()) continue;
                assertNativeExecutable(candidate);
                const canonical = normalizeDriveLetter(fs.realpathSync(candidate));
                assertNativeExecutable(canonical);
                return canonical;
            } catch (error) {
                if (error.code === "OPENOCD_EXECUTABLE_UNSUPPORTED") throw error;
                /* try the next PATH entry */
            }
        }
    }
    return configured;
}

function matchesOpenOcdExecutable(requested, configured, resolved) {
    const setting = String(configured || "").trim();
    return (
        (String(requested || "").trim() === "openocd" && (!setting || setting === "openocd")) ||
        resolveExecutablePath(requested) === normalizeDriveLetter(resolved)
    );
}

function scriptsRootCandidates(executable) {
    const binary = resolveExecutablePath(executable);
    if (!binary || (!binary.includes("/") && !binary.includes("\\"))) return [];
    const prefix = path.dirname(path.dirname(binary));
    const candidates = [
        isBundledOpenOcd(binary) ? undefined : process.env.OPENOCD_SCRIPTS,
        path.join(prefix, "scripts"),
        // xPack archives keep bin/ and openocd/scripts/ as siblings.
        path.join(prefix, "openocd", "scripts"),
        // System packages and EmberProbe's bundled build use share/openocd/scripts/.
        path.join(prefix, "share", "openocd", "scripts")
    ].filter(Boolean);
    return [...new Set(candidates.map((candidate) => path.resolve(candidate)))];
}

function isBundledOpenOcd(binary) {
    const prefix = path.dirname(path.dirname(binary));
    // The packager adds this inventory to both EmberProbe platform archives.
    return fs.existsSync(path.join(prefix, "distro-info", "emberprobe-targets.json"));
}

function openOcdEnvironment(binary) {
    if (!isBundledOpenOcd(binary)) return undefined;
    const env = { ...process.env };
    // Windows environment variable lookup is case-insensitive.
    for (const key of Object.keys(env)) if (key.toUpperCase() === "OPENOCD_SCRIPTS") delete env[key];
    return env;
}

function resolveConfigFile(scriptsRoot, kind, config) {
    if (!isSafeCfgPath(config) || (kind !== "interface" && kind !== "target")) {
        throw Object.assign(new Error(`非法的 OpenOCD ${kind} 配置名：${config}`), { code: "OPENOCD_CONFIG_INVALID" });
    }
    let base;
    const candidate = path.join(scriptsRoot, kind, ...config.split("/"));
    let resolved;
    try {
        base = fs.realpathSync(path.join(scriptsRoot, kind));
        resolved = fs.realpathSync(candidate);
        if (!fs.statSync(resolved).isFile()) throw new Error("Not a configuration file");
    } catch (error) {
        throw Object.assign(new Error(`OpenOCD 配置脚本不存在：${kind}/${config}`), {
            code: "OPENOCD_CONFIG_NOT_FOUND",
            details: { candidate }
        });
    }
    const relative = path.relative(base, resolved);
    if (!relative || leavesDirectory(relative)) {
        throw Object.assign(new Error(`OpenOCD 配置脚本越界：${kind}/${config}`), { code: "OPENOCD_CONFIG_INVALID" });
    }
    return resolved;
}

function resolveTargetFile(executable, root, target) {
    try {
        return resolveConfigFile(root, "target", target);
    } catch (error) {
        const moved = relocatedTarget(target);
        if (error.code !== "OPENOCD_CONFIG_NOT_FOUND" || !moved || !isBundledOpenOcd(executable)) throw error;
        return resolveConfigFile(root, "target", moved);
    }
}

// OpenOCD looks up relative scripts in cwd first. Every launch path should use this result and run OpenOCD with
// scriptsRoot as cwd, so target/, interface/ or mem_helper.tcl in the workspace cannot shadow the official scripts.
function resolveOpenOcdLaunch(executable, probe, target, transport = "auto") {
    normalizeTransport(transport);
    const resolvedExecutable = resolveExecutablePath(executable);
    try {
        if (!fs.statSync(resolvedExecutable).isFile()) throw new Error("Not a file");
        fs.accessSync(resolvedExecutable, fs.constants.X_OK);
    } catch (cause) {
        throw Object.assign(new Error(`OpenOCD executable is missing or not executable: ${executable}`), {
            code: "OPENOCD_NOT_FOUND",
            cause
        });
    }
    const scriptsRoot = findScriptsRoot(resolvedExecutable);
    if (!scriptsRoot) {
        throw Object.assign(new Error(`无法定位与 OpenOCD 匹配的 scripts 目录：${executable}`), {
            code: "OPENOCD_SCRIPTS_NOT_FOUND"
        });
    }
    if (
        transport !== "auto" &&
        transport !== "jtag" &&
        boardArch(target) === "riscv" &&
        isBundledOpenOcd(resolvedExecutable)
    )
        throw Object.assign(new Error(`${target} requires JTAG. Select auto or jtag as the transport.`), {
            code: "OPENOCD_TRANSPORT_INVALID"
        });
    const canonicalRoot = fs.realpathSync(scriptsRoot);
    return {
        executable: resolvedExecutable,
        scriptsRoot: canonicalRoot,
        cwd: canonicalRoot,
        probePath: resolveConfigFile(canonicalRoot, "interface", probe),
        targetPath: resolveTargetFile(resolvedExecutable, canonicalRoot, target)
    };
}

function findScriptsRoot(executable) {
    for (const candidate of scriptsRootCandidates(executable)) {
        try {
            if (fs.statSync(path.join(candidate, "target")).isDirectory()) return candidate;
        } catch (error) {
            /* try the next supported layout */
        }
    }
    return "";
}

function walkCfgFiles(root, current = root, output = []) {
    let entries;
    try {
        entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
        return output;
    }
    for (const entry of entries) {
        const absolute = path.join(current, entry.name);
        if (entry.isDirectory()) walkCfgFiles(root, absolute, output);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith(".cfg")) {
            const relative = path.relative(root, absolute).split(path.sep).join("/");
            if (isSafeCfgPath(relative)) output.push(relative);
        }
    }
    return output;
}

function discoverTargetConfigs(executable) {
    const scriptsRoot = findScriptsRoot(executable);
    if (!scriptsRoot) return [];
    return walkCfgFiles(path.join(scriptsRoot, "target")).sort((a, b) =>
        a.localeCompare(b, "en", { numeric: true, sensitivity: "base" })
    );
}

function discoverInterfaceConfigs(executable) {
    const scriptsRoot = findScriptsRoot(executable);
    if (!scriptsRoot) return [];
    return walkCfgFiles(path.join(scriptsRoot, "interface")).sort((a, b) =>
        a.localeCompare(b, "en", { numeric: true, sensitivity: "base" })
    );
}

module.exports = {
    normalizeTransport,
    normalizeRtos,
    normalizeCmsisDapTcp,
    normalizeResetConfig,
    isTcpInterfacePath,
    isVerifiedBridgedTcp,
    isTcpPeekDrainContext,
    OPENOCD_RTOS_NAMES,
    OPENOCD_FLASH_PRESETS,
    normalizeOpenOcdFlashPreset,
    openOcdFlashPresetArgs,
    buildOpenOcdConfigArgs,
    buildOpenOcdOneShotArgs,
    buildOpenOcdRtosArgs,
    normalizeTargetSelection,
    buildOpenOcdTargetArgs,
    isSafeCfgPath,
    resolveExecutablePath,
    scriptsRootCandidates,
    isBundledOpenOcd,
    openOcdEnvironment,
    matchesOpenOcdExecutable,
    findScriptsRoot,
    resolveConfigFile,
    resolveOpenOcdLaunch,
    discoverTargetConfigs,
    discoverInterfaceConfigs
};
