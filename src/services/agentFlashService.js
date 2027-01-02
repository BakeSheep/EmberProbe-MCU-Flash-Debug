"use strict";

const fsSync = require("fs");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { inspectElf } = require("../elfFile");
const { canonicalFileSync, leavesDirectory, normalizeFileIdentity } = require("../fileIdentity");
const { diagnosticForError } = require("../agent/client");
const {
    fingerprint,
    bindFlashPlan,
    assertObservedFlashIdentity,
    attachmentFingerprint
} = require("../flashAuthorization");
const { resolveExecutablePath } = require("../hardware/openocdLaunch");
const { resolveOpenOcdLaunch } = require("../openocdScripts");
const { runOpenOcdOnce } = require("./openocdExec");
const { probeOpenOcdCompatibility } = require("../hardware/flashCommon");
const { prepareProbeConnection } = require("../hardware/probePreflight");
const { createOpenOcdAgentFlashHandlers, isOpenOcdFallbackConfig } = require("../hardware/openocdFlashExec");

const { hasCompleteAgentFlashFacet } = require("../backends/contract");

// An adapter can scope an offline helper around the host callback, but cannot
// reopen that callback after returning or release a lease while work is still running.
async function withSingleAttachment(facet, context, use) {
    let open = true;
    let pending;
    try {
        await facet.withAgentAttachment(context, (identity, attach) => {
            if (!open || pending || typeof attach !== "function")
                throw Object.assign(new Error("Invalid Flash attachment callback"), {
                    code: "FLASH_CONFIRMATION_INVALID"
                });
            pending = Promise.resolve().then(() => use(identity, attach));
            pending.catch(() => {});
            return pending;
        });
    } finally {
        open = false;
        if (pending) await pending;
    }
}

function canonicalPath(target) {
    const resolved = path.resolve(String(target || ""));
    try {
        return fsSync.realpathSync.native ? fsSync.realpathSync.native(resolved) : fsSync.realpathSync(resolved);
    } catch {
        return resolved;
    }
}

function assertWorkspacePath(workspace, target, label) {
    const resolved = path.resolve(workspace, String(target));
    const workspaceKey = normalizeFileIdentity(workspace);
    const check = (candidate) => {
        const relative = path.relative(workspaceKey, normalizeFileIdentity(candidate));
        if (leavesDirectory(relative)) {
            throw Object.assign(new Error(`${label} must be inside the current workspace`), {
                code: "PATH_OUTSIDE_WORKSPACE"
            });
        }
    };
    check(resolved);
    if (fsSync.existsSync(resolved)) {
        check(canonicalPath(resolved));
        return;
    }
    let ancestor = path.dirname(resolved);
    while (!fsSync.existsSync(ancestor)) {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
    }
    check(canonicalPath(ancestor));
}

class AgentFlashService {
    constructor(options) {
        this.getConfig = options.getConfig;
        this.getSnapshot = options.getSnapshot || null;
        this.getSelectedProbe = options.getSelectedProbe || (() => this.getConfig()?.selectedProbe || null);
        this.listProbes = options.listProbes || null;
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
        this.forgetFirmware = options.forgetFirmware;
        this.yieldRtt = options.yieldRtt || null;
        this.yieldOwnRtt = options.yieldOwnRtt || null;
        this.notifyRtt = options.notifyRtt || null;
        this.getBackendRouter = options.getBackendRouter || (() => null);
    }

    _resolveOperation(feature) {
        const router = this.getBackendRouter();
        if (router) {
            const operation = router.requireOperation(feature, { agent: true });
            if (!hasCompleteAgentFlashFacet(operation?.facet)) {
                throw Object.assign(new Error(`Feature ${feature} does not expose a complete Agent flash executor`), {
                    code: "BACKEND_UNSUPPORTED",
                    retryable: false
                });
            }
            return { router, operation, facet: operation.facet, backend: operation.backend };
        }
        const configured = this.getConfig() || {};
        if (this.nativeFlash?.supportsAgentConfig?.(configured)) {
            return {
                router: null,
                operation: null,
                facet: this.nativeFlash.createAgentFlashFacet(),
                backend: { id: configured.backend }
            };
        }
        if (isOpenOcdFallbackConfig(configured)) {
            return {
                router: null,
                operation: null,
                facet: { supportsAgentFlash: true, ...createOpenOcdAgentFlashHandlers() },
                backend: { id: configured.backend || "openocd" }
            };
        }
        throw Object.assign(new Error(`Backend ${configured.backend} does not support Agent flash`), {
            code: "BACKEND_UNSUPPORTED",
            retryable: false
        });
    }

    async resolveOpenOcd(configured = this.getConfig().openocdPath) {
        const executable = await this.resolveExecutable(configured);
        if (this.getConfig().openocdPath !== configured) {
            throw Object.assign(new Error("The configured OpenOCD changed while resolving its executable"), {
                code: "OPENOCD_EXECUTABLE_MISMATCH"
            });
        }
        return resolveExecutablePath(executable);
    }

    async plan(params = {}) {
        const program = params.program !== false;
        const feature = program ? "flash" : "flashVerify";
        const boundWorkspace = this.cwd?.();
        let workspace;
        if (boundWorkspace) {
            workspace = canonicalPath(boundWorkspace);
            if (params.workspace !== undefined && params.workspace !== null && String(params.workspace).trim()) {
                const requested = canonicalPath(params.workspace);
                if (normalizeFileIdentity(requested) !== normalizeFileIdentity(workspace)) {
                    throw Object.assign(new Error("Workspace path does not match the bound project"), {
                        code: "PATH_OUTSIDE_WORKSPACE"
                    });
                }
            }
        } else {
            workspace = canonicalPath(params.workspace || process.cwd());
        }
        if (params.elf !== undefined && params.elf !== null && String(params.elf).trim()) {
            assertWorkspacePath(workspace, params.elf, "ELF path");
        }
        const snapshot = (await this.getSnapshot?.()) || this.getConfig?.() || {};
        const selectedProbe = snapshot.selectedProbe || this.getSelectedProbe?.() || null;
        const configured = selectedProbe ? { ...snapshot, selectedProbe } : { ...snapshot };
        let resolved;
        try {
            resolved = this._resolveOperation(feature);
        } catch (error) {
            return {
                workspace,
                backend: configured.backend || this.getBackendRouter()?.activeBackend?.()?.id || "",
                ready: false,
                notes: [error.message],
                diagnostics: [diagnosticForError(error, { operation: program ? "flash.plan" : "flash.verify" })]
            };
        }
        const { router, operation, facet, backend } = resolved;
        const planOptions = {
            workspace,
            program,
            ...(params.elf !== undefined ? { elf: params.elf } : {}),
            ...(params.target !== undefined ? { target: params.target } : {}),
            ...(params.probe !== undefined ? { probe: params.probe } : {}),
            ...(params.openocd !== undefined ? { openocd: params.openocd } : {}),
            ...(params.transport !== undefined ? { transport: params.transport } : {}),
            ...((params.probeSerial ?? params["probe-serial"]) !== undefined
                ? { "probe-serial": params.probeSerial ?? params["probe-serial"] }
                : {}),
            ...((params.adapterSpeedKhz ?? params["adapter-speed-khz"]) !== undefined
                ? { "adapter-speed-khz": params.adapterSpeedKhz ?? params["adapter-speed-khz"] }
                : {})
        };
        if (typeof facet.planAgentFlash === "function") {
            return facet.planAgentFlash(planOptions, {
                backend,
                configured,
                resolveOpenOcd: (value) => this.resolveOpenOcd(value),
                resolveLaunch: this.resolveLaunch,
                check: this.check,
                listProbes: this.listProbes,
                assertCurrent: () => router?.assertOperationCurrent(operation, feature, { agent: true })
            });
        }
        const notes = [];
        const diagnostics = [];
        const sources = {
            elf: planOptions.elf ? "explicit" : configured.elf ? "config" : "none",
            target: planOptions.target ? "explicit" : configured.mcu ? "config" : "none",
            probe: planOptions.probe ? "explicit" : configured.debugger ? "config" : "none"
        };
        let request = {};
        try {
            request = await facet.prepareAgentRequest(params, {
                configured,
                getSelectedProbe: () => this.getSelectedProbe?.(),
                assertFlashAvailable: () => this.assertFlashAvailable?.(),
                resolveOpenOcd: (value) => this.resolveOpenOcd(value)
            });
        } catch (error) {
            diagnostics.push(diagnosticForError(error, { operation: "flash.plan" }));
            notes.push(error.message);
        }
        let elf = String(planOptions.elf || configured.elf || "");
        let elfSha256 = "";
        let elfMtimeUtc = "";
        if (!elf) {
            notes.push("Select an ELF in EmberProbe or pass elf.");
        } else {
            try {
                if (!path.isAbsolute(elf)) elf = path.resolve(workspace, elf);
                elf = canonicalFileSync(elf);
                const stats = fsSync.statSync(elf);
                if (!stats.isFile())
                    throw Object.assign(new Error("ELF path must be a file"), { code: "ELF_FILE_INVALID" });
                elfMtimeUtc = stats.mtime.toISOString();
                elfSha256 = (await inspectElf(elf)).sha256;
            } catch (error) {
                diagnostics.push(diagnosticForError(error, { operation: "elf.read" }));
                notes.push(`Cannot read ELF: ${error.message}`);
            }
        }
        const target = String(request.target || planOptions.target || configured.mcu || "");
        if (!target) notes.push("Select a target MCU in EmberProbe or pass target.");
        return {
            workspace,
            backend: backend.id,
            usesOpenOcdScripts: false,
            target,
            probe: String(request.probe || planOptions.probe || configured.debugger || ""),
            transport: String(request.transport || planOptions.transport || configured.transport || ""),
            probeSerial: String(request.probeSerial || ""),
            adapterSpeedKhz: Number(request.adapterSpeedKhz || 0),
            elf,
            elfSha256,
            elfMtimeUtc,
            ready: Boolean(elfSha256 && target && !notes.length),
            notes,
            sources,
            diagnostics
        };
    }

    async request(params, resolved = null) {
        const active =
            resolved || this._resolveOperation(params?.operation === "flash.verify" ? "flashVerify" : "flash");
        const configured = this.getConfig() || {};
        const backendId = active?.backend?.id || configured.backend || "";
        if (backendId && [params.backendId, params.backend].some((id) => id !== undefined && id !== backendId)) {
            throw Object.assign(new Error("The Flash backend changed"), { code: "PROBE_CONFIGURATION_CHANGED" });
        }
        return active.facet.prepareAgentRequest(params, {
            configured,
            getSelectedProbe: () => this.getSelectedProbe?.(),
            assertFlashAvailable: () => this.assertFlashAvailable?.(),
            resolveOpenOcd: (value) => this.resolveOpenOcd(value)
        });
    }

    async authorize(params = {}) {
        const feature = params.operation === "flash.verify" ? "flashVerify" : "flash";
        const resolved = this._resolveOperation(feature);
        const { router, operation, facet, backend } = resolved;
        const assertCurrent = () => router?.assertOperationCurrent(operation, feature, { agent: true });
        // Probe preflight participates in admission even before flash confirmation.
        const request = await this.request(params, resolved);
        const elf = await inspectElf(params.elf);
        this.assertDigest(elf.sha256, params.elfSha256);
        const operationName = params.operation || "flash.execute";
        assertCurrent();
        const needsLease = facet.agentIdentityRequiresLease !== false;
        let lease = null;
        if (needsLease) {
            this.coordinator.assertAvailable?.("agentRead", ["rtt"]);
            const rttYielded = this.yieldOwnRtt?.("agentRead");
            if (rttYielded) await rttYielded;
            assertCurrent();
            lease = this.coordinator.acquire("agentRead");
            if (this.coordinator.idleClosing) await this.coordinator.waitForIdleRelease();
        }
        try {
            assertCurrent();
            if (needsLease) {
                await this.request(request, resolved);
                assertCurrent();
            }
            const identity = await facet.prepareAgentIdentity(request, {
                backend,
                elf,
                cwd: this.cwd,
                getConfig: this.getConfig,
                nativeFlash: this.nativeFlash,
                assertFlashAvailable: this.assertFlashAvailable,
                prepare: this.prepare,
                resolveLaunch: this.resolveLaunch,
                check: this.check,
                assertCurrent
            });
            if (needsLease) await this.request(request, resolved);
            assertCurrent();
            return this.authorization.authorize(
                bindFlashPlan(identity, backend.id, elf, operationName),
                params.confirmationId
            );
        } finally {
            lease?.release();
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
        if (actual !== expected) {
            throw Object.assign(new Error("ELF changed before execution"), {
                code: "ELF_CHANGED_DURING_FLASH_CONFIRMATION"
            });
        }
    }

    authorizeExecution(plan, params, verify, remember) {
        if (
            !params.confirmationId &&
            !this.authorization.isFullyAllowed?.(plan) &&
            (verify || !this.authorization.isTrusted?.(plan))
        ) {
            throw Object.assign(
                new Error(verify ? "Flash verification confirmation is required" : "Flash confirmation is required"),
                {
                    code: "FLASH_CONFIRMATION_REQUIRED",
                    stage: "authorize",
                    category: "user_decision",
                    retryable: false
                }
            );
        }
        try {
            return this.authorization.authorize(plan, params.confirmationId, { remember });
        } catch (error) {
            if (error && typeof error === "object" && !error.stage) error.stage = "authorize";
            throw error;
        }
    }

    async acquireDownloadLease(assertCurrent, state = null) {
        assertCurrent();
        if (this.isDebugActive())
            throw Object.assign(new Error("The debug probe is busy"), {
                code: "PROBE_BUSY",
                activeOperation: "debug",
                details: { activeOperation: "debug", requestedOperation: "download" }
            });
        // RTT releases its probe hold for the flash and re-attaches once a session is available again; a flash that
        // another operation blocks anyway must not interrupt it.
        if (this.yieldRtt) {
            this.coordinator.assertAvailable("download", ["rtt"]);
            const rttYielded = this.yieldRtt("agentDownload");
            if (rttYielded) {
                if (state) state.rttYielded = true;
                await rttYielded;
            }
        }
        assertCurrent();
        const downloadLease = this.coordinator.acquire("download");
        try {
            if (this.coordinator.idleClosing) await this.coordinator.waitForIdleRelease();
            return downloadLease;
        } catch (error) {
            downloadLease.release();
            throw error;
        }
    }

    async _finalizeExecution({
        plan,
        authorization,
        execResult,
        elf,
        sha256,
        verify,
        remember,
        rttYielded,
        assertCurrent
    }) {
        const verified = execResult.verified === true;
        let permissionWarning;
        if (verified) {
            try {
                assertCurrent();
                if (execResult.recordConnection) await this.recordSuccess(execResult.recordConnection);
                assertCurrent();
                if (!verify) {
                    await this.recordFlashed?.({ elf, sha256, connection: plan });
                    assertCurrent();
                    if (remember) await this.authorization.remember(plan, assertCurrent);
                }
            } catch (error) {
                permissionWarning = error.message;
                if (!verify)
                    await Promise.resolve()
                        .then(() => this.forgetFirmware?.())
                        .catch(() => {});
            }
        }
        return {
            code: verified ? 0 : 1,
            verified,
            ...(execResult.backend ? { backend: execResult.backend } : {}),
            elf,
            elfSha256: sha256,
            ...(execResult.verifiedBytes !== undefined ? { verifiedBytes: execResult.verifiedBytes } : {}),
            ...(execResult.imageResults !== undefined ? { imageResults: execResult.imageResults } : {}),
            ...(rttYielded ? { rttYielded: true } : {}),
            permission: { mode: authorization.mode, ...this.authorization.status?.(plan) },
            ...(permissionWarning ? { permissionWarning } : {}),
            ...(verify ? {} : { programming: execResult.programming }),
            ...(execResult.detail !== undefined ? { detail: execResult.detail } : {}),
            ...(verified ? {} : execResult.diagnostic !== undefined ? { diagnostic: execResult.diagnostic } : {}),
            ...(execResult.commands !== undefined ? { commands: execResult.commands } : {}),
            ...(execResult.lines !== undefined ? { lines: execResult.lines } : {})
        };
    }

    async execute(params = {}, verify = false) {
        const feature = verify ? "flashVerify" : "flash";
        const resolved = this._resolveOperation(feature);
        const { router, operation, facet, backend } = resolved;
        const assertCurrent = () => router?.assertOperationCurrent(operation, feature, { agent: true });
        const request = await this.request(params, resolved);
        const leaseOnAttach = facet.agentLeaseMode === "on-attach";
        const leaseState = { rttYielded: false };
        let lease = leaseOnAttach ? null : await this.acquireDownloadLease(assertCurrent, leaseState);
        let temporary;
        try {
            assertCurrent();
            // Plans come from flash.authorize; execution never issues a confirmation itself. Without an ID,
            // a workspace permission or the explicit full-access grant must apply to the current connection.
            const remember = !verify && !!params.remember;
            if (!params.confirmationId && remember)
                throw Object.assign(new Error("Flash confirmation is required"), {
                    code: "FLASH_CONFIRMATION_REQUIRED",
                    stage: "authorize",
                    category: "user_decision",
                    retryable: false
                });
            temporary = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-flash-"));
            const snapshot = path.join(temporary, "firmware.elf");
            const inspected = await inspectElf(params.elf, { snapshot });
            const { path: elf, sha256 } = inspected;
            this.assertDigest(sha256, params.elfSha256);
            assertCurrent();
            await this.request(request, resolved);
            assertCurrent();
            const operationName = verify ? "flash.verify" : "flash.execute";

            // The host owns authorization and acquisition even when planning must precede attachment.
            const assertLeaseActive = () => {
                assertCurrent();
                if (!lease || lease.released || this.isDebugActive()) {
                    const activeOperation = this.isDebugActive()
                        ? "debug"
                        : this.coordinator?.firstActive?.() || "unknown";
                    throw Object.assign(new Error("The debug probe is busy"), {
                        code: "PROBE_BUSY",
                        activeOperation,
                        details: { activeOperation, requestedOperation: "download" }
                    });
                }
            };
            if (leaseOnAttach) {
                let authorized, concretePlan, execution;
                const attachmentContext = {
                    request,
                    inspected,
                    snapshot,
                    cwd: this.cwd,
                    getConfig: this.getConfig,
                    nativeFlash: this.nativeFlash,
                    assertFlashAvailable: this.assertFlashAvailable,
                    assertCurrent: () => (lease ? assertLeaseActive() : assertCurrent())
                };
                await withSingleAttachment(facet, attachmentContext, async (identity, attach) => {
                    assertCurrent();
                    const plan = bindFlashPlan(identity, backend.id, inspected, operationName);
                    const expectedAttachment = attachmentFingerprint(plan);
                    authorized = this.authorizeExecution(plan, params, verify, remember);
                    if (!authorized.authorized) return;
                    lease = await this.acquireDownloadLease(assertCurrent, leaseState);
                    assertLeaseActive();
                    const attached = await attach();
                    assertLeaseActive();
                    concretePlan = bindFlashPlan(attached.identity, backend.id, inspected, operationName);
                    if (expectedAttachment !== attachmentFingerprint(concretePlan))
                        throw Object.assign(new Error("Flash attachment does not match the authorized plan"), {
                            code: "FLASH_CONFIRMATION_INVALID",
                            stage: "authorize"
                        });
                    if (
                        !params.confirmationId &&
                        authorized.mode === "workspace" &&
                        !this.authorization.isTrusted(concretePlan)
                    ) {
                        await this.authorization.revokeTrust(plan);
                        throw Object.assign(
                            new Error("The attached MCU or link speed changed. Request a new Flash confirmation."),
                            {
                                code: "FLASH_CONFIRMATION_REQUIRED",
                                stage: "authorize",
                                category: "user_decision",
                                retryable: false
                            }
                        );
                    }
                    execution = await facet.executeAgentFlash({ attached, verify, assertCurrent: assertLeaseActive });
                });
                if (authorized && !authorized.authorized) return authorized;
                if (!execution || !concretePlan)
                    throw Object.assign(new Error("Missing authorized attachment"), {
                        code: "FLASH_CONFIRMATION_REQUIRED"
                    });
                return await this._finalizeExecution({
                    plan: concretePlan,
                    authorization: authorized,
                    execResult: execution,
                    elf,
                    sha256,
                    verify,
                    remember,
                    rttYielded: leaseState.rttYielded,
                    assertCurrent: assertLeaseActive
                });
            }

            let prepared;
            const identity = await facet.prepareAgentIdentity(request, {
                backend,
                elf: inspected,
                forExecute: true,
                prepare: this.prepare,
                resolveLaunch: this.resolveLaunch,
                check: this.check,
                assertCurrent,
                onPrepared: (value) => {
                    prepared = value;
                }
            });
            await this.request(request, resolved);
            assertCurrent();
            assertLeaseActive();
            const plan = bindFlashPlan(identity, backend.id, inspected, operationName);
            const expectedFingerprint = fingerprint(plan);
            const authorization = this.authorizeExecution(plan, params, verify, remember);
            if (!authorization.authorized) return authorization;
            const verifyAuthorizedIdentity = (observed) => {
                assertLeaseActive();
                assertObservedFlashIdentity(plan, observed);
                if (fingerprint(plan) !== expectedFingerprint) {
                    throw Object.assign(new Error("The hardware target changed after Flash confirmation"), {
                        code: "FLASH_CONFIRMATION_INVALID",
                        category: "user_decision",
                        retryable: false
                    });
                }
            };
            // Only the private, bounded snapshot whose digest was authorized is consumed.
            const execResult = await facet.executeAgentFlash({
                request,
                prepared,
                authorizedPlan: plan,
                verifyAuthorizedIdentity,
                snapshot,
                verify,
                resolveLaunch: this.resolveLaunch,
                check: this.check,
                run: this.run,
                assertCurrent: assertLeaseActive
            });
            return await this._finalizeExecution({
                plan,
                authorization,
                execResult,
                elf,
                sha256,
                verify,
                remember,
                rttYielded: leaseState.rttYielded,
                assertCurrent: assertLeaseActive
            });
        } finally {
            try {
                if (temporary) await fs.rm(temporary, { recursive: true, force: true });
            } finally {
                if (lease) lease.release();
                if (lease || leaseState.rttYielded) this.notifyRtt?.();
            }
        }
    }
}

module.exports = { AgentFlashService, hasCompleteAgentFlashFacet };
