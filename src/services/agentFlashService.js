"use strict";

const fs = require("fs/promises");
const { inspectElf } = require("../../skills/_emberprobe/elf-file");
const os = require("os");
const path = require("path");
const { matchesOpenOcdExecutable, resolveExecutablePath } = require("../../skills/_emberprobe/openocd-launch");
const { quoteTclWord } = require("../openocdRunner");
const { resolveOpenOcdLaunch } = require("../openocdScripts");
const { runOpenOcdOnce } = require("./openocdExec");
const { probeOpenOcdCompatibility } = require("../../skills/_emberprobe/flash-common");
const { prepareProbeConnection } = require("../../skills/_emberprobe/probe-preflight");
const {
    buildFlashProgramCommand,
    requiresFlashBounds,
    flashClockTracker,
    flashSpeedKhz,
    flashTimeoutMs
} = require("../../skills/_emberprobe/openocd-flash");
const { imageRanges } = require("./flashImageBounds");

class AgentFlashService {
    constructor(options) {
        this.getConfig = options.getConfig;
        this.resolveExecutable = options.resolveExecutable || resolveExecutablePath;
        this.coordinator = options.coordinator;
        this.authorization = options.authorization;
        this.isDebugActive = options.isDebugActive;
        this.resolveLaunch = options.resolveLaunch || resolveOpenOcdLaunch;
        this.check = options.check || probeOpenOcdCompatibility;
        this.run = options.run || runOpenOcdOnce;
        this.prepare = options.prepare || prepareProbeConnection;
        this.recordSuccess = options.recordSuccess || (async () => {});
        this.recordFlashed = options.recordFlashed || null;
        this.yieldRtt = options.yieldRtt || null;
        this.yieldOwnRtt = options.yieldOwnRtt || null;
        this.notifyRtt = options.notifyRtt || null;
        this.getBackendRouter = options.getBackendRouter || (() => null);
    }

    async resolveOpenOcd(configured = this.getConfig().openocdPath) {
        const executable = await this.resolveExecutable(configured);
        if (this.getConfig().openocdPath !== configured)
            throw Object.assign(new Error("The configured OpenOCD changed while resolving its executable"), {
                code: "OPENOCD_EXECUTABLE_MISMATCH"
            });
        return resolveExecutablePath(executable);
    }

    async request(params) {
        const configured = this.getConfig();
        const executable = await this.resolveOpenOcd(configured.openocdPath);
        if (!executable)
            throw Object.assign(new Error("Configure OpenOCD before flashing: the executable could not be prepared"), {
                code: "OPENOCD_NOT_FOUND"
            });
        for (const key of ["openocd", "executable"]) {
            // Installed older skills may send the configured default name as a placeholder.
            if (params[key] !== undefined && !matchesOpenOcdExecutable(params[key], configured.openocdPath, executable))
                throw Object.assign(new Error("Agent OpenOCD must match the configured executable"), {
                    code: "OPENOCD_EXECUTABLE_MISMATCH"
                });
        }
        return {
            executable,
            openocd: executable,
            probe: params.probe ?? configured.debugger,
            target: params.target ?? configured.mcu,
            transport: params.transport ?? configured.transport,
            probeSerial: params.probeSerial ?? configured.probeSerial,
            adapterSpeedKhz: params.adapterSpeedKhz ?? configured.adapterSpeedKhz
        };
    }

    async authorize(params = {}) {
        const feature = params.operation === "flash.verify" ? "flashVerify" : "flash";
        const router = this.getBackendRouter();
        const operation = router?.requireOperation(feature, { agent: true });
        // Probe preflight participates in admission even before flash confirmation.
        const rttYielded = this.yieldOwnRtt?.("agentRead");
        if (rttYielded) await rttYielded;
        const lease = this.coordinator.acquire("agentRead");
        try {
            router?.assertOperationCurrent(operation, feature, { agent: true });
            const request = await this.request(params);
            const elf = await inspectElf(params.elf);
            this.assertDigest(elf.sha256, params.elfSha256);
            await this.request(request);
            router?.assertOperationCurrent(operation, feature, { agent: true });
            const connection = await this.prepare(request);
            await this.request(request);
            router?.assertOperationCurrent(operation, feature, { agent: true });
            return this.authorization.authorize(
                { ...this.identity(request, connection), elf, operation: params.operation || "flash.execute" },
                params.confirmationId
            );
        } finally {
            lease.release();
        }
    }

    async permission(params = {}) {
        const action = String(params.action || "status");
        if (action === "status") return this.authorization.status();
        if (action === "reset") return this.authorization.reset();
        throw Object.assign(new Error(`Unsupported Flash permission action: ${action}`), {
            code: "INVALID_PERMISSION_ACTION"
        });
    }

    assertDigest(actual, expected) {
        if (actual !== expected)
            throw Object.assign(new Error("ELF changed before execution"), {
                code: "ELF_CHANGED_DURING_FLASH_CONFIRMATION"
            });
    }

    identity(request, connection) {
        return {
            transport: connection.transport,
            target: request.target,
            probe: request.probe,
            openocd: connection.openocd,
            probeSerial: connection.probeSerial,
            selectionIdentity: connection.selectionIdentity,
            adapterSpeedKhz: connection.adapterSpeedKhz
        };
    }

    async execute(params = {}, verify = false) {
        const feature = verify ? "flashVerify" : "flash";
        const router = this.getBackendRouter();
        const operation = router?.requireOperation(feature, { agent: true });
        const request = await this.request(params);
        if (this.isDebugActive()) throw Object.assign(new Error("The debug probe is busy"), { code: "PROBE_BUSY" });
        // RTT releases its probe hold for the flash and re-attaches once a session is available again; a flash that
        // another operation blocks anyway must not interrupt it.
        if (this.yieldRtt) {
            router?.assertOperationCurrent(operation, feature, { agent: true });
            this.coordinator.assertAvailable("download", ["rtt"]);
            const rttYielded = this.yieldRtt("agentDownload");
            if (rttYielded) await rttYielded;
        }
        const lease = this.coordinator.acquire("download");
        let temporary;
        try {
            router?.assertOperationCurrent(operation, feature, { agent: true });
            // Plans come from flash.authorize; execution never issues a confirmation itself. Without an ID,
            // a workspace permission or the explicit full-access grant must apply to the current connection.
            const remember = !verify && !!params.remember;
            if (!params.confirmationId && remember) throw new Error("Flash confirmation is required");
            temporary = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-flash-"));
            const snapshot = path.join(temporary, "firmware.elf");
            const inspected = await inspectElf(params.elf, { snapshot });
            const { path: elf, sha256 } = inspected;
            this.assertDigest(sha256, params.elfSha256);
            await this.request(request);
            const launch = this.resolveLaunch(request.executable, request.probe, request.target, request.transport);
            const compatible = await this.check(launch.executable);
            if (!compatible.compatible) throw new Error(`Incompatible OpenOCD ${compatible.version}`);
            router?.assertOperationCurrent(operation, feature, { agent: true });
            const connection = await this.prepare(request, { resolveLaunch: () => launch });
            await this.request(request);
            router?.assertOperationCurrent(operation, feature, { agent: true });
            if (lease.released || this.isDebugActive())
                throw Object.assign(new Error("The debug probe is busy"), { code: "PROBE_BUSY" });
            const plan = {
                ...this.identity(request, connection),
                elf: inspected,
                operation: verify ? "flash.verify" : "flash.execute"
            };
            if (
                !params.confirmationId &&
                !this.authorization.isFullyAllowed?.(plan) &&
                (verify || !this.authorization.isTrusted?.(plan))
            )
                throw Object.assign(
                    new Error(
                        verify ? "Flash verification confirmation is required" : "Flash confirmation is required"
                    ),
                    {
                        code: "FLASH_CONFIRMATION_REQUIRED",
                        category: "user_decision",
                        retryable: false
                    }
                );
            const authorization = this.authorization.authorize(plan, params.confirmationId, { remember });
            if (!authorization.authorized) return authorization;
            // Only the private, bounded snapshot whose digest was authorized is consumed.
            const word = quoteTclWord(snapshot.replace(/\\/g, "/"));
            const verifyCommand =
                'set o [[target current] curstate]; set h 0; set rc 0; set msg ""; ' +
                'if {$o ne "halted"} { set rc [catch {halt} msg]; if {!$rc} { set h 1 } }; ' +
                `if {!$rc} { set rc [catch { verify_image ${word} } msg] }; ` +
                "if {$h} { set rrc [catch {resume} rmsg]; if {!$rc && $rrc} { set rc $rrc; set msg $rmsg } }; " +
                'if {$rc} { echo "EP_VERIFY FAIL $msg" } else { echo "EP_VERIFY OK" }; shutdown';
            const commands = verify
                ? ["set _ep_target [target current]; $_ep_target configure -work-area-size 0", "init", verifyCommand]
                : [
                      "foreach _ep_target [target names] { $_ep_target configure -work-area-backup 1 }",
                      buildFlashProgramCommand(
                          word,
                          flashSpeedKhz(connection),
                          requiresFlashBounds(request.target) ? imageRanges({ file: snapshot }) : undefined,
                          { explicitSpeed: Number(connection.adapterSpeedKhz) > 0 }
                      )
                  ];
            let verifyResult;
            const programming = { unchanged: false, flashClockKhz: 0, speedFallback: false };
            const trackFlashClock = flashClockTracker();
            const execution = await this.run({
                executable: launch.executable,
                probe: request.probe,
                target: request.target,
                transport: connection.transport,
                probeSerial: connection.probeSerial,
                adapterSerial: connection.adapterSerial,
                adapterBackend: connection.adapterBackend,
                cmsisDapQuirk: connection.cmsisDapQuirk,
                targetCheck: connection.targetCheck,
                selectionIdentity: connection.selectionIdentity,
                profile: connection.profile,
                adapterSpeedKhz: connection.adapterSpeedKhz,
                inventory: connection.inventory,
                resolveLaunch: () => launch,
                buildCommands: () => commands,
                timeoutMs: flashTimeoutMs(connection, 120000),
                waitForCloseOnTimeout: true,
                onLine: (line) => {
                    if (/^\s*EP_VERIFY (OK|FAIL)\b/.test(line)) verifyResult = line;
                    const clock = trackFlashClock(line);
                    if (clock) programming.flashClockKhz = clock;
                    if (/^\s*EP_FLASH_STAGE=speed_fallback\s*$/.test(line)) programming.speedFallback = true;
                }
            });
            const resultLines = verifyResult ? [verifyResult] : execution.openocdTail;
            const failed = resultLines.find((line) => /^\s*EP_VERIFY FAIL\b/.test(line));
            const verified =
                execution.exitCode === 0 &&
                (!verify || (!failed && resultLines.some((line) => /^\s*EP_VERIFY OK\b/.test(line))));
            let permissionWarning;
            if (verified && !lease.released) {
                await this.recordSuccess(connection);
                if (!verify) await this.recordFlashed?.({ elf, sha256, connection: plan });
                if (remember) {
                    try {
                        await this.authorization.remember(plan);
                    } catch (error) {
                        permissionWarning = error.message;
                    }
                }
            }
            return {
                verified,
                elf,
                elfSha256: sha256,
                permission: { mode: authorization.mode, ...this.authorization.status?.(plan) },
                ...(permissionWarning ? { permissionWarning } : {}),
                code: verified ? 0 : 1,
                ...(verify ? {} : { programming }),
                detail:
                    failed ||
                    (verified ? "" : execution.diagnostic?.message || `OpenOCD exited with code ${execution.exitCode}`),
                ...(verified ? {} : { diagnostic: execution.diagnostic }),
                commands: execution.commands,
                lines: execution.openocdTail
            };
        } finally {
            try {
                if (temporary) await fs.rm(temporary, { recursive: true, force: true });
            } finally {
                lease.release();
                this.notifyRtt?.();
            }
        }
    }
}

module.exports = { AgentFlashService };
