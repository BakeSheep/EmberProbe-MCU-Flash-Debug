"use strict";

const { matchesOpenOcdExecutable, isVerifiedBridgedTcp, buildOpenOcdOneShotArgs } = require("./openocdLaunch");
const {
    assertFlashTarget,
    quoteTclWord,
    buildFlashProgramCommand,
    requiresFlashBounds,
    flashClockTracker,
    flashSpeedKhz,
    flashTimeoutMs
} = require("./openocdFlash");
const { externalCommands } = require("./openocdExternalFlash");
const { createHash } = require("crypto");
const fs = require("fs");
const { flashSizeBaseForTarget } = require("../chip/rules");
const { invalid } = require("../services/deploymentPlan");
const { withTargetCheck, targetCheckCommand } = require("../chip/targetIdentity");
const { imageRanges, imageBufferRanges } = require("../services/flashImageBounds");

const PRESERVE_WORK_AREA_CMD = "foreach _ep_target [target names] { $_ep_target configure -work-area-backup 1 }";

function buildOpenOcdVerifyCommands(fileWord) {
    const verifyCommand =
        'set o [[target current] curstate]; set h 0; set rc 0; set msg ""; ' +
        'if {$o ne "halted"} { set rc [catch {halt} msg]; if {!$rc} { set h 1 } }; ' +
        `if {!$rc} { set rc [catch { verify_image ${fileWord} } msg] }; ` +
        "if {$h} { set rrc [catch {resume} rmsg]; if {!$rc && $rrc} { set rc $rrc; set msg $rmsg } }; " +
        'if {$rc} { echo "EP_VERIFY FAIL $msg" } else { echo "EP_VERIFY OK" }; shutdown';
    return ["set _ep_target [target current]; $_ep_target configure -work-area-size 0", "init", verifyCommand];
}

// The bundled STM32 driver can fall back to maximum capacity when the size
// register is unreadable. Require both a direct reading and a matching bank.
// Run this in the programming process, before the first reset or erase.
function deploymentChecks(snapshot, target, connection) {
    const { identity, ranges } = connection.deployment;
    if (
        target !== "stm32f4x.cfg" ||
        identity.target !== "STM32F407VG" ||
        connection.targetCheck ||
        /[{}\r\n]/.test(snapshot)
    )
        throw invalid("deployment.openocd");
    const bytes = fs.readFileSync(snapshot);
    if (
        createHash("sha256").update(bytes).digest("hex") !== connection.elfSha256 ||
        JSON.stringify(imageBufferRanges(bytes, {})) !== JSON.stringify(ranges) ||
        ranges.some(([start, end]) => start < 0x08000000 || end > 0x08100000)
    )
        throw invalid("deployment.changed");
    return [
        "init",
        targetCheckCommand(target),
        "set uid [dict get $_ep_target_id uid]; " +
            'if {![regexp {^[0-9A-F]{24}$} $uid] || $uid eq "000000000000000000000000" || $uid eq "FFFFFFFFFFFFFFFFFFFFFFFF" || ' +
            '[_ep_target_key cpuid [dict get $_ep_target_id cpuid]] ne "410FC240" || ' +
            '[_ep_target_key idcode [dict get $_ep_target_id idcode]] ne "00000413" || ' +
            `[read_memory 0x${flashSizeBaseForTarget(target).toString(16)} 16 1] != 1024} { error {Unexpected STM32F4 identity or capacity} }; ` +
            "flash probe stm32f4x.flash; set bank [lindex [flash list] 0]; " +
            'if {[dict get $bank target] ne [target current] || [dict get $bank name] ne "stm32f4x.flash" || ' +
            '[dict get $bank driver] ne "stm32f2x" || [dict get $bank base] != 0x08000000 || ' +
            "[dict get $bank size] != 0x100000} { error {Unexpected STM32F4 Flash bank} }; echo EP_DEPLOYMENT_OK"
    ];
}

function buildOpenOcdProgramCommands(
    snapshot,
    target,
    connection = {},
    { skipWorkAreaBackup = false, launch = null } = {}
) {
    assertFlashTarget(launch?.executable, target);
    if (connection.deployment?.identity?.external)
        return [PRESERVE_WORK_AREA_CMD, ...externalCommands(snapshot, target, connection)];
    const word = quoteTclWord(snapshot.replace(/\\/g, "/"));
    const verifiedBridged = isVerifiedBridgedTcp(connection, launch);
    const omitWorkAreaBackup =
        verifiedBridged && (skipWorkAreaBackup === true || connection.skipWorkAreaBackup === true);
    const programCmd = buildFlashProgramCommand(
        word,
        connection.deployment ? 0 : flashSpeedKhz(connection, launch),
        requiresFlashBounds(target) ? imageRanges({ file: snapshot }) : undefined,
        {
            explicitSpeed: Number(connection.adapterSpeedKhz) > 0,
            allowHighRtt: verifiedBridged && connection.allowHighRtt === true
        }
    );
    if (connection.deployment)
        return [PRESERVE_WORK_AREA_CMD, ...deploymentChecks(snapshot, target, connection), programCmd];
    return omitWorkAreaBackup ? [programCmd] : [PRESERVE_WORK_AREA_CMD, programCmd];
}

/**
 * @param {{ launch: any, snapshot: string, target: string, transport?: string, connection?: Record<string, any>, verify?: boolean, skipWorkAreaBackup?: boolean }} options
 */
function buildOpenOcdFlashInvocation({
    launch,
    snapshot,
    target,
    transport = "auto",
    connection = {},
    verify = false,
    skipWorkAreaBackup = false
}) {
    const normalizedPath = snapshot.replace(/\\/g, "/");
    const commands = verify
        ? buildOpenOcdVerifyCommands(quoteTclWord(normalizedPath))
        : buildOpenOcdProgramCommands(normalizedPath, target, connection, { skipWorkAreaBackup, launch });
    const checkedCommands = withTargetCheck(commands, connection.targetCheck, target);
    const args = buildOpenOcdOneShotArgs(launch, transport, connection, checkedCommands);
    return { commands: checkedCommands, args };
}

function createAgentFlashOutputTracker() {
    let verifyResult;
    const programming = { unchanged: false, flashClockKhz: 0, speedFallback: false };
    const trackFlashClock = flashClockTracker();
    return {
        programming,
        onLine(line) {
            if (/^\s*EP_VERIFY (OK|FAIL)\b/.test(line)) verifyResult = line;
            const clock = trackFlashClock(line);
            if (clock) programming.flashClockKhz = clock;
            if (/^\s*EP_FLASH_STAGE=speed_fallback\s*$/.test(line)) programming.speedFallback = true;
        },
        summarize(execution, verify, recordConnection = null) {
            const resultLines = verifyResult ? [verifyResult] : execution.openocdTail || [];
            const failed = resultLines.find((line) => /^\s*EP_VERIFY FAIL\b/.test(line));
            const verified =
                execution.exitCode === 0 &&
                (!verify || (!failed && resultLines.some((line) => /^\s*EP_VERIFY OK\b/.test(line))));
            return {
                verified,
                programming,
                detail:
                    failed ||
                    (verified ? "" : execution.diagnostic?.message || `OpenOCD exited with code ${execution.exitCode}`),
                diagnostic: execution.diagnostic,
                commands: execution.commands,
                lines: execution.openocdTail,
                recordConnection
            };
        }
    };
}

async function resolveOpenOcdAgentExecutable(params, { configured, resolveOpenOcd }) {
    const executable = await resolveOpenOcd(configured.openocdPath);
    if (!executable) {
        throw Object.assign(new Error("Configure OpenOCD before flashing: the executable could not be prepared"), {
            code: "OPENOCD_NOT_FOUND"
        });
    }
    for (const key of ["openocd", "executable"]) {
        // The configured default name can act as a placeholder for the resolved executable.
        if (params[key] !== undefined && !matchesOpenOcdExecutable(params[key], configured.openocdPath, executable)) {
            throw Object.assign(new Error("Agent OpenOCD must match the configured executable"), {
                code: "OPENOCD_EXECUTABLE_MISMATCH"
            });
        }
    }
    return executable;
}

/**
 * @param {{ launch: any, request: Record<string, any>, connection?: Record<string, any>, snapshot: string, verify?: boolean, skipWorkAreaBackup?: boolean, run: Function, recordConnection?: any }} options
 */
async function executeOpenOcdFlashRun({
    launch,
    request,
    connection = {},
    snapshot,
    verify = false,
    skipWorkAreaBackup = false,
    run,
    recordConnection = null
}) {
    const word = quoteTclWord(snapshot.replace(/\\/g, "/"));
    const commands = verify
        ? buildOpenOcdVerifyCommands(word)
        : buildOpenOcdProgramCommands(snapshot, request.target, connection, { skipWorkAreaBackup, launch });
    const tracker = createAgentFlashOutputTracker();
    const execution = await run({
        executable: launch.executable,
        probe: connection.probe || request.probe,
        target: request.target,
        transport: connection.transport ?? request.transport,
        ...(connection.probeSerial !== undefined ? { probeSerial: connection.probeSerial } : {}),
        ...(connection.adapterSerial !== undefined ? { adapterSerial: connection.adapterSerial } : {}),
        ...(connection.adapterBackend !== undefined ? { adapterBackend: connection.adapterBackend } : {}),
        ...(connection.cmsisDapQuirk !== undefined ? { cmsisDapQuirk: connection.cmsisDapQuirk } : {}),
        ...(connection.dapPowerDownOnExit !== undefined ? { dapPowerDownOnExit: connection.dapPowerDownOnExit } : {}),
        ...(connection.openocdFlashPreset !== undefined ? { openocdFlashPreset: connection.openocdFlashPreset } : {}),
        ...(connection.targetCheck !== undefined ? { targetCheck: connection.targetCheck } : {}),
        ...(connection.selectionIdentity !== undefined ? { selectionIdentity: connection.selectionIdentity } : {}),
        ...(connection.profile !== undefined ? { profile: connection.profile } : {}),
        ...(connection.inventory !== undefined ? { inventory: connection.inventory } : {}),
        ...(connection.cmsisDapTcp !== undefined ? { cmsisDapTcp: connection.cmsisDapTcp } : {}),
        ...(connection.resetConfig !== undefined ? { resetConfig: connection.resetConfig } : {}),
        ...(connection.backendKind !== undefined ? { backendKind: connection.backendKind } : {}),
        ...(connection.bridgedTcp !== undefined ? { bridgedTcp: connection.bridgedTcp } : {}),
        ...(connection.allowFlashSpeedBoost !== undefined
            ? { allowFlashSpeedBoost: connection.allowFlashSpeedBoost }
            : {}),
        ...(connection.flashSpeedKhz !== undefined ? { flashSpeedKhz: connection.flashSpeedKhz } : {}),
        ...(connection.allowHighRtt !== undefined ? { allowHighRtt: connection.allowHighRtt } : {}),
        adapterSpeedKhz: connection.adapterSpeedKhz,
        resolveLaunch: () => launch,
        buildCommands: () => commands,
        timeoutMs: flashTimeoutMs(connection, 120000),
        waitForCloseOnTimeout: true,
        onLine: (line) => tracker.onLine(line)
    });
    return tracker.summarize(execution, verify, recordConnection);
}

function isOpenOcdFallbackConfig(configured) {
    return !configured?.backend || configured.backend === "openocd";
}

function createOpenOcdAgentFlashHandlers() {
    return {
        async prepareAgentRequest(params, { configured, resolveOpenOcd }) {
            const executable = await resolveOpenOcdAgentExecutable(params, { configured, resolveOpenOcd });
            return {
                backend: "openocd",
                executable,
                openocd: executable,
                probe: params.probe ?? configured.debugger,
                target: params.target ?? configured.mcu,
                transport: params.transport ?? configured.transport,
                probeSerial: params.probeSerial ?? configured.probeSerial,
                adapterSpeedKhz: params.adapterSpeedKhz ?? configured.adapterSpeedKhz,
                openocdFlashPreset: params.openocdFlashPreset ?? configured.openocdFlashPreset ?? ""
            };
        },
        async prepareAgentIdentity(request, { forExecute, resolveLaunch, check, prepare, assertCurrent, onPrepared }) {
            let launch;
            if (forExecute) {
                launch = resolveLaunch(request.executable, request.probe, request.target, request.transport);
                const compatible = await check(launch.executable);
                if (!compatible.compatible) throw new Error(`Incompatible OpenOCD ${compatible.version}`);
                assertCurrent?.();
            }
            const connection = await prepare(request, launch ? { resolveLaunch: () => launch } : undefined);
            onPrepared?.({ launch, connection });
            return {
                transport: connection.transport,
                target: request.target,
                probe: request.probe,
                openocd: connection.openocd,
                probeSerial: connection.probeSerial,
                selectionIdentity: connection.selectionIdentity,
                adapterSpeedKhz: connection.adapterSpeedKhz,
                ...(connection.openocdFlashPreset ? { openocdFlashPreset: connection.openocdFlashPreset } : {})
            };
        },
        async executeAgentFlash({ request, prepared, snapshot, verify, resolveLaunch, check, run, assertCurrent }) {
            let launch = prepared?.launch;
            let connection = prepared?.connection;
            if (!launch) {
                launch = resolveLaunch(request.executable, request.probe, request.target, request.transport);
                const compatible = await check(launch.executable);
                if (!compatible.compatible) throw new Error(`Incompatible OpenOCD ${compatible.version}`);
                assertCurrent?.();
            }
            if (!connection) connection = request;
            return executeOpenOcdFlashRun({
                launch,
                request,
                connection,
                snapshot,
                verify,
                skipWorkAreaBackup: false,
                run,
                recordConnection: connection
            });
        }
    };
}

module.exports = {
    PRESERVE_WORK_AREA_CMD,
    buildOpenOcdVerifyCommands,
    buildOpenOcdProgramCommands,
    buildOpenOcdFlashInvocation,
    createAgentFlashOutputTracker,
    resolveOpenOcdAgentExecutable,
    executeOpenOcdFlashRun,
    isOpenOcdFallbackConfig,
    createOpenOcdAgentFlashHandlers
};
