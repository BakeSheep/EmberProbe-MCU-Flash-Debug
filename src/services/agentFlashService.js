"use strict";

const fs = require("fs/promises");
const { inspectElf } = require("../elfFile");
const os = require("os");
const path = require("path");
const { matchesOpenOcdExecutable, resolveExecutablePath } = require("../hardware/openocdLaunch");
const { quoteTclWord } = require("../openocdRunner");
const { resolveOpenOcdLaunch } = require("../openocdScripts");
const { runOpenOcdOnce } = require("./openocdExec");
const { probeOpenOcdCompatibility } = require("../hardware/flashCommon");
const { prepareProbeConnection } = require("../hardware/probePreflight");
const {
    buildFlashProgramCommand,
    requiresFlashBounds,
    flashClockTracker,
    flashSpeedKhz,
    flashTimeoutMs
} = require("../hardware/openocdFlash");
const { imageRanges } = require("./flashImageBounds");
const { FLASH_CHIPS, nativeFlashOptionsMatch, nativeFlashSpeed } = require("../hardware/native-flash-options");
const { normalizeProbeSerial } = require("../hardware/probeConnection");
const {
    NEAR_DAP_FLASH_PROBE,
    buildNearDapOpenOcdFlashOptions,
    nearDapFlashAuthorizationIdentity
} = require("../nearDapFlash");

class AgentFlashService {
    constructor(options) {
        this.getConfig = options.getConfig;
        this.resolveExecutable = options.resolveExecutable || resolveExecutablePath;
        this.coordinator = options.coordinator;
        this.authorization = options.authorization;
        this.nativeFlash = options.nativeFlash;
        this.cwd = options.cwd;
        this.assertFlashAvailable = options.assertFlashAvailable;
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

    async request(params, resolvedBackendId = "") {
        const configured = this.getConfig();
        const backend = resolvedBackendId || configured.backend || "openocd";
        if (params.backend && params.backend !== backend)
            throw Object.assign(new Error("The Flash backend changed"), { code: "PROBE_CONFIGURATION_CHANGED" });
        if (backend === "probe-rs") {
            this.assertFlashAvailable?.();
            const target = FLASH_CHIPS.get(configured.probeRsChip);
            if (!nativeFlashOptionsMatch(configured, params))
                throw Object.assign(new Error("Native Flash must use the workspace MCU, USB probe and SWD settings"), {
                    code: "PROBE_CONFIGURATION_CHANGED",
                    retryable: false
                });
            return {
                backend,
                target,
                probe: configured.debugger,
                probeSerial: params.probeSerial,
                transport: "swd",
                adapterSpeedKhz: nativeFlashSpeed(configured)
            };
        }
        const executable = await this.resolveOpenOcd(configured.openocdPath);
        if (!executable)
            throw Object.assign(new Error("Configure OpenOCD before flashing: the executable could not be prepared"), {
                code: "OPENOCD_NOT_FOUND"
            });
        for (const key of ["openocd", "executable"]) {
            // The configured default name can act as a placeholder for the resolved executable.
            if (params[key] !== undefined && !matchesOpenOcdExecutable(params[key], configured.openocdPath, executable))
                throw Object.assign(new Error("Agent OpenOCD must match the configured executable"), {
                    code: "OPENOCD_EXECUTABLE_MISMATCH"
                });
        }
        if (backend === "near-dap") {
            return {
                backend,
                executable,
                openocd: executable,
                probe: NEAR_DAP_FLASH_PROBE,
                target: params.target ?? configured.mcu,
                transport: "swd",
                probeSerial: "",
                adapterSpeedKhz: params.adapterSpeedKhz ?? configured.adapterSpeedKhz
            };
        }
        return {
            backend,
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
        const resolved = router?.requireOperation(feature, { agent: true });
        // Probe preflight participates in admission even before flash confirmation.
        const request = await this.request(params, resolved?.backend.id);
        const elf = await inspectElf(params.elf);
        this.assertDigest(elf.sha256, params.elfSha256);
        const operation = params.operation || "flash.execute";
        if (request.backend === "probe-rs")
            return this.withNative(
                request,
                elf,
                elf.path,
                (identity) => this.authorization.authorize({ ...identity, elf, operation }, params.confirmationId),
                () => router?.assertOperationCurrent(resolved, feature, { agent: true })
            );
        const rttYielded = this.yieldOwnRtt?.("agentRead");
        if (rttYielded) await rttYielded;
        const lease = this.coordinator.acquire("agentRead");
        try {
            router?.assertOperationCurrent(resolved, feature, { agent: true });
            await this.request(request, resolved?.backend.id);
            router?.assertOperationCurrent(resolved, feature, { agent: true });
            if (request.backend === "near-dap") {
                const prepared = await resolved.backend.facets.discovery.prepareConnection(request);
                await this.request(request, resolved.backend.id);
                router?.assertOperationCurrent(resolved, feature, { agent: true });
                return this.authorization.authorize(
                    { ...nearDapFlashAuthorizationIdentity(request, prepared), elf, operation },
                    params.confirmationId
                );
            }
            const connection = await this.prepare(request);
            await this.request(request, resolved?.backend.id);
            router?.assertOperationCurrent(resolved, feature, { agent: true });
            return this.authorization.authorize(
                { ...this.identity(request, connection), elf, operation },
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

    withNative(request, elf, snapshot, use, assertLease) {
        const assertActive = () => {
            this.assertFlashAvailable?.();
            assertLease?.();
        };
        return this.nativeFlash.withPlan(
            { cwd: this.cwd(), elf: snapshot, elfSha256: elf.sha256, assertActive },
            (identity, attach) => {
                if (
                    request.target !== identity.target ||
                    request.probe !== identity.probe ||
                    request.adapterSpeedKhz !== identity.adapterSpeedKhz
                )
                    throw Object.assign(new Error("Native Flash settings changed during preparation"), {
                        code: "PROBE_CONFIGURATION_CHANGED",
                        retryable: false
                    });
                const family = identity.selectionIdentity.family;
                if (
                    request.probeSerial &&
                    normalizeProbeSerial(request.probeSerial, family) !==
                        normalizeProbeSerial(identity.probeSerial, family)
                )
                    throw Object.assign(new Error("The USB probe does not match the workspace selection"), {
                        code: "PROBE_IDENTITY_UNVERIFIED",
                        retryable: false
                    });
                return use(identity, attach);
            }
        );
    }

    authorizeExecution(plan, params, verify, remember) {
        if (
            !params.confirmationId &&
            !this.authorization.isFullyAllowed?.(plan) &&
            (verify || !this.authorization.isTrusted?.(plan))
        )
            throw Object.assign(
                new Error(verify ? "Flash verification confirmation is required" : "Flash confirmation is required"),
                { code: "FLASH_CONFIRMATION_REQUIRED", category: "user_decision", retryable: false }
            );
        return this.authorization.authorize(plan, params.confirmationId, { remember });
    }

    async executeNative(request, inspected, snapshot, params, verify, remember, assertCurrent) {
        let lease;
        try {
            const execution = await this.withNative(
                request,
                inspected,
                snapshot,
                async (identity, attach) => {
                    const plan = { ...identity, elf: inspected, operation: verify ? "flash.verify" : "flash.execute" };
                    const authorization = this.authorizeExecution(plan, params, verify, remember);
                    if (!authorization.authorized) return { authorization };

                    lease = await this.acquireDownloadLease(assertCurrent);
                    const attached = await attach();
                    const concretePlan = { ...plan, ...attached.identity };
                    if (
                        !params.confirmationId &&
                        authorization.mode === "workspace" &&
                        !this.authorization.isTrusted(concretePlan)
                    ) {
                        await this.authorization.revokeTrust(plan);
                        throw Object.assign(
                            new Error("The attached MCU or link speed changed. Request a new Flash confirmation."),
                            {
                                code: "FLASH_CONFIRMATION_REQUIRED",
                                category: "user_decision",
                                retryable: false
                            }
                        );
                    }
                    try {
                        return { plan: concretePlan, authorization, result: await attached.perform(verify) };
                    } catch (error) {
                        if (!verify || error.code !== "PROBE_RS_FLASH_VERIFY_FAILED") throw error;
                        return {
                            plan: concretePlan,
                            authorization,
                            result: {
                                diagnostic: {
                                    code: error.code,
                                    message: error.message,
                                    retryable: false,
                                    details: error.details
                                }
                            }
                        };
                    }
                },
                () => {
                    assertCurrent();
                    if (lease && (lease.released || this.isDebugActive()))
                        throw Object.assign(new Error("The debug probe is busy"), { code: "PROBE_BUSY" });
                }
            );
            const { plan, authorization, result } = execution;
            if (!result) return authorization;
            let permissionWarning;
            if (!verify) {
                await Promise.resolve()
                    .then(() =>
                        this.recordFlashed?.({ elf: inspected.path, sha256: inspected.sha256, connection: plan })
                    )
                    .catch(() => {});
                if (remember && !lease.released) {
                    try {
                        await this.authorization.remember(plan);
                    } catch (error) {
                        permissionWarning = error.message;
                    }
                }
            }
            return {
                code: result.diagnostic ? 1 : 0,
                verified: !result.diagnostic,
                backend: "probe-rs",
                elf: inspected.path,
                elfSha256: inspected.sha256,
                ...(result.diagnostic
                    ? { diagnostic: result.diagnostic, detail: result.diagnostic.message }
                    : { verifiedBytes: result.verifiedBytes, imageResults: result.imageResults }),
                permission: { mode: authorization.mode, ...this.authorization.status?.(plan) },
                ...(permissionWarning ? { permissionWarning } : {}),
                ...(verify
                    ? {}
                    : { programming: { unchanged: false, flashClockKhz: result.speedKhz, speedFallback: false } })
            };
        } finally {
            if (lease) {
                lease.release();
                this.notifyRtt?.();
            }
        }
    }

    async acquireDownloadLease(assertCurrent) {
        assertCurrent();
        if (this.isDebugActive()) throw Object.assign(new Error("The debug probe is busy"), { code: "PROBE_BUSY" });
        // RTT releases its probe hold for the flash and re-attaches once a session is available again; a flash that
        // another operation blocks anyway must not interrupt it.
        if (this.yieldRtt) {
            this.coordinator.assertAvailable("download", ["rtt"]);
            const rttYielded = this.yieldRtt("agentDownload");
            if (rttYielded) await rttYielded;
        }
        assertCurrent();
        return this.coordinator.acquire("download");
    }

    async execute(params = {}, verify = false) {
        const feature = verify ? "flashVerify" : "flash";
        const router = this.getBackendRouter();
        const operation = router?.requireOperation(feature, { agent: true });
        const assertCurrent = () => router?.assertOperationCurrent(operation, feature, { agent: true });
        const request = await this.request(params, operation?.backend.id);
        const lease = request.backend === "probe-rs" ? null : await this.acquireDownloadLease(assertCurrent);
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
            await this.request(request, operation?.backend.id);
            if (request.backend === "probe-rs")
                return await this.executeNative(request, inspected, snapshot, params, verify, remember, assertCurrent);
            const isNearDap = request.backend === "near-dap";
            const launch = this.resolveLaunch(request.executable, request.probe, request.target, request.transport);
            const compatible = await this.check(launch.executable);
            if (!compatible.compatible) throw new Error(`Incompatible OpenOCD ${compatible.version}`);
            router?.assertOperationCurrent(operation, feature, { agent: true });
            const nearDapPrepared = isNearDap
                ? await operation.backend.facets.discovery.prepareConnection(request)
                : null;
            const connection = isNearDap ? null : await this.prepare(request, { resolveLaunch: () => launch });
            await this.request(request, operation?.backend.id);
            router?.assertOperationCurrent(operation, feature, { agent: true });
            if (lease.released || this.isDebugActive())
                throw Object.assign(new Error("The debug probe is busy"), { code: "PROBE_BUSY" });
            const plan = {
                ...(isNearDap
                    ? nearDapFlashAuthorizationIdentity(request, nearDapPrepared)
                    : this.identity(request, connection)),
                elf: inspected,
                operation: verify ? "flash.verify" : "flash.execute"
            };
            const authorization = this.authorizeExecution(plan, params, verify, remember);
            if (!authorization.authorized) return authorization;
            // Only the private, bounded snapshot whose digest was authorized is consumed.
            const word = quoteTclWord(snapshot.replace(/\\/g, "/"));
            const verifyCommand =
                'set o [[target current] curstate]; set h 0; set rc 0; set msg ""; ' +
                'if {$o ne "halted"} { set rc [catch {halt} msg]; if {!$rc} { set h 1 } }; ' +
                `if {!$rc} { set rc [catch { verify_image ${word} } msg] }; ` +
                "if {$h} { set rrc [catch {resume} rmsg]; if {!$rc && $rrc} { set rc $rrc; set msg $rmsg } }; " +
                'if {$rc} { echo "EP_VERIFY FAIL $msg" } else { echo "EP_VERIFY OK" }; shutdown';
            let verifyResult;
            const programming = { unchanged: false, flashClockKhz: 0, speedFallback: false };
            const trackFlashClock = flashClockTracker();
            const runWithConnection = (activeConnection) => {
                const commands = verify
                    ? [
                          "set _ep_target [target current]; $_ep_target configure -work-area-size 0",
                          "init",
                          verifyCommand
                      ]
                    : [
                          "foreach _ep_target [target names] { $_ep_target configure -work-area-backup 1 }",
                          buildFlashProgramCommand(
                              word,
                              flashSpeedKhz(activeConnection),
                              requiresFlashBounds(request.target) ? imageRanges({ file: snapshot }) : undefined,
                              {
                                  explicitSpeed: Number(activeConnection.adapterSpeedKhz) > 0,
                                  allowHighRtt: activeConnection.allowHighRtt === true
                              }
                          )
                      ];
                return this.run({
                    executable: launch.executable,
                    probe: request.probe,
                    target: request.target,
                    transport: activeConnection.transport,
                    probeSerial: activeConnection.probeSerial,
                    adapterSerial: activeConnection.adapterSerial,
                    adapterBackend: activeConnection.adapterBackend,
                    cmsisDapQuirk: activeConnection.cmsisDapQuirk,
                    cmsisDapTcp: activeConnection.cmsisDapTcp,
                    resetConfig: activeConnection.resetConfig,
                    backendKind: activeConnection.backendKind,
                    allowFlashSpeedBoost: activeConnection.allowFlashSpeedBoost,
                    flashSpeedKhz: activeConnection.flashSpeedKhz,
                    allowHighRtt: activeConnection.allowHighRtt,
                    targetCheck: activeConnection.targetCheck,
                    selectionIdentity: activeConnection.selectionIdentity,
                    profile: activeConnection.profile,
                    adapterSpeedKhz: activeConnection.adapterSpeedKhz,
                    inventory: activeConnection.inventory,
                    resolveLaunch: () => launch,
                    buildCommands: () => commands,
                    timeoutMs: flashTimeoutMs(activeConnection, 120000),
                    waitForCloseOnTimeout: true,
                    onLine: (line) => {
                        if (/^\s*EP_VERIFY (OK|FAIL)\b/.test(line)) verifyResult = line;
                        const clock = trackFlashClock(line);
                        if (clock) programming.flashClockKhz = clock;
                        if (/^\s*EP_FLASH_STAGE=speed_fallback\s*$/.test(line)) programming.speedFallback = true;
                    }
                });
            };
            const execution = isNearDap
                ? await operation.backend.facets.flash.withEndpoint(nearDapPrepared, (endpoint) =>
                      runWithConnection(
                          buildNearDapOpenOcdFlashOptions(endpoint, { adapterSpeedKhz: request.adapterSpeedKhz })
                      )
                  )
                : await runWithConnection(connection);
            const resultLines = verifyResult ? [verifyResult] : execution.openocdTail;
            const failed = resultLines.find((line) => /^\s*EP_VERIFY FAIL\b/.test(line));
            const verified =
                execution.exitCode === 0 &&
                (!verify || (!failed && resultLines.some((line) => /^\s*EP_VERIFY OK\b/.test(line))));
            let permissionWarning;
            if (verified && !lease.released) {
                if (!isNearDap) await this.recordSuccess(connection);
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
                if (lease) {
                    lease.release();
                    this.notifyRtt?.();
                }
            }
        }
    }
}

module.exports = { AgentFlashService };
