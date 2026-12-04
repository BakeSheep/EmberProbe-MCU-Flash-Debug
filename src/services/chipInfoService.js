"use strict";
const { serializeError } = require("./errorEnvelope");
const { decodeCpuid } = require("../chip/rules");
const { resolvedConnectionIdentity, assertWriteIdentity } = require("../hardware/probeConnection");
const { backendConnectionIdentity } = require("../backends/contract");

class ChipInfoService {
    constructor(options) {
        this.vscode = options.vscode;
        this.context = options.context;
        this.cacheKeys = options.cacheKeys;
        this.chipInfo = options.chipInfo;
        this.nativeBackend = options.nativeBackend;
        this.nativeSession = options.nativeSession;
        this.nativeRead = options.nativeRead;
        this.nativeSettings = options.nativeSettings;
        this.nativeSessionCurrent = options.nativeSessionCurrent;
        this.coordinator = options.coordinator;
        this.t = options.t;
        this.resolveExecutable = options.resolveExecutable;
        this.prepareConnection = options.prepareConnection;
        this.resolveProbe = options.resolveProbe;
        this.recordSuccess = options.recordSuccess || (async () => {});
        this.commandContext = options.commandContext;
        this.onPost = options.onPost;
        this.onDiagnostics = options.onDiagnostics;
        this.isDebugActive = options.isDebugActive;
        this.yieldRtt = options.yieldRtt || null;
        this.getBackendRouter = options.getBackendRouter || (() => null);
        this.info = null;
        /** @type {any} */
        this.infoConnection = null;
    }

    get running() {
        return this.readingNative || this.coordinator.isActive("chipInfo");
    }

    post(status, info) {
        if (info) this.onPost({ type: "chipInfo", info });
        if (status) this.onPost({ type: "chipInfoStatus", ...status });
    }

    sync(post) {
        if (this.info) post({ type: "chipInfo", info: this.info });
        const state = this.running ? "reading" : this.info ? "ready" : "idle";
        const key = this.running ? "chip.reading" : this.info ? "chip.done" : "chip.notRead";
        post({ type: "chipInfoStatus", state, key });
    }

    rejectBusy(key, code, forAgent) {
        const error = Object.assign(new Error(this.t(key)), { i18nKey: key, code });
        this.post({ state: "error", key });
        if (forAgent) throw error;
        return null;
    }

    async readNative(forAgent) {
        if (this.running) return this.rejectBusy("chip.reading", "CHIP_READ_RUNNING", forAgent);
        const settings = this.nativeSettings();
        const session = this.nativeSession();
        let lease;
        this.readingNative = true;
        try {
            const assertCurrent = () => {
                if (
                    settings !== this.nativeSettings() ||
                    session !== this.nativeSession() ||
                    (session && !this.nativeSessionCurrent(session))
                )
                    throw Object.assign(new Error(this.t("backend.configurationChanged")), {
                        code: "PROBE_CONFIGURATION_CHANGED",
                        i18nKey: "backend.configurationChanged"
                    });
            };
            assertCurrent();
            if (!session) lease = this.coordinator.acquire("chipInfo");
            this.post({ state: "reading", key: "chip.reading" });
            const observed = await (session ? session.readChip() : this.nativeRead(this.commandContext().cwd));
            assertCurrent();
            const decoded = decodeCpuid(observed.cpuid);
            const info = {
                ...observed,
                backend: "probe-rs",
                cpuid: decoded?.raw,
                core: decoded?.core,
                coreRevision: decoded?.revision,
                readAt: new Date().toISOString()
            };
            this.info = info;
            this.infoConnection = null;
            this.post({ state: "ready", key: "chip.done" }, info);
            return info;
        } catch (error) {
            this.post({
                state: "error",
                key: error.i18nKey,
                message: error.message,
                diagnostic: serializeError(error)
            });
            if (forAgent) throw error;
            return null;
        } finally {
            this.readingNative = false;
            lease?.release();
        }
    }
    async customOptions(backend, interactive) {
        const options = {
            cwd: this.commandContext().cwd,
            probe: this.context.workspaceState.get(this.cacheKeys.debugger),
            target: this.context.workspaceState.get(this.cacheKeys.mcuCore),
            backendId: backend.id
        };
        const prepared = await backend.facets.discovery?.prepareConnection?.(options, interactive);
        return { ...options, ...prepared, backendId: backend.id };
    }

    assertControlIdentity(identity) {
        if (!identity || JSON.stringify(identity) !== JSON.stringify(this.infoConnection))
            throw Object.assign(new Error(this.t("chip.readAgain")), {
                i18nKey: "chip.readAgain",
                code: "CHIP_INFO_STALE"
            });
    }

    async read(forAgent = false) {
        if (this.nativeBackend?.()) return this.readNative(forAgent);
        const startedAt = Date.now();
        if (this.running) return this.rejectBusy("chip.reading", "CHIP_READ_RUNNING", forAgent);
        if (this.coordinator.isActive("download")) return this.rejectBusy("chip.busyDownload", "PROBE_BUSY", forAgent);
        if (this.coordinator.isActive("liveWatch")) return this.rejectBusy("chip.busyLive", "PROBE_BUSY", forAgent);
        if (this.coordinator.isActive("agentRead")) return this.rejectBusy("chip.busyAgent", "PROBE_BUSY", forAgent);
        if (this.coordinator.isActive("debugStart") || this.isDebugActive()) {
            return this.rejectBusy("chip.busyDebug", "PROBE_BUSY", forAgent);
        }
        let lease;
        let target;
        let configMs = null;
        let preflightMs = null;
        let openOcdMs = null;
        let saveMs = null;
        const diagnosticReport = () => ({
            ...(diagnostics || {}),
            target,
            timings: { configMs, preflightMs, openOcdMs, saveMs, totalMs: Date.now() - startedAt }
        });
        let diagnostics = null;
        try {
            const router = this.getBackendRouter?.();
            const chipResolved = router?.requireOperation("chipInfo");
            if (chipResolved && chipResolved.backend.id !== "openocd") {
                await this.yieldRtt?.("chipInfo");
                lease = this.coordinator.acquire("chipInfo");
                this.post({ state: "reading", key: "chip.reading" });
                const options = await this.customOptions(chipResolved.backend, !forAgent);
                router.assertOperationCurrent(chipResolved, "chipInfo");
                const identity = backendConnectionIdentity(chipResolved.backend, options, { required: false });
                const info = await chipResolved.facet.read(options, (event) => {
                    if (event?.stage === "raw") diagnostics = event;
                });
                info.readAt = new Date().toISOString();
                this.info = info;
                this.infoConnection = identity;
                this.infoBackend = chipResolved.backend;
                this.infoGeneration = chipResolved.generation;
                this.post({ state: "ready", key: "chip.done" }, info);
                this.onDiagnostics(diagnosticReport(), info);
                return info;
            }
            const reject = (key, code) => {
                throw Object.assign(new Error(this.t(key)), { i18nKey: key, code });
            };
            // A chip read needs no ELF, but probe discovery cannot supply a missing target.
            target = this.context.workspaceState.get(this.cacheKeys.mcuCore);
            if (!target) reject("chip.needConfig", "CONFIG_INCOMPLETE");
            const probe = this.context.workspaceState.get(this.cacheKeys.debugger) || (await this.resolveProbe?.());
            if (!probe) reject("chip.needConfig", "CONFIG_INCOMPLETE");
            await this.yieldRtt?.("chipInfo");
            lease = this.coordinator.acquire("chipInfo");
            router?.assertOperationCurrent(chipResolved, "chipInfo");
            const configured = this.vscode.workspace.getConfiguration("emberprobe").get("openocdPath", "openocd");
            const executable = await this.resolveExecutable(configured);
            if (!executable) reject("chip.notReady", "OPENOCD_NOT_READY");
            configMs = Date.now() - startedAt;
            this.post({ state: "reading", key: "chip.reading" });
            const { cwd } = this.commandContext();
            const preflightStartedAt = Date.now();
            const connection = this.prepareConnection
                ? await this.prepareConnection({ executable, probe, target }, !forAgent)
                : {};
            preflightMs = Date.now() - preflightStartedAt;
            const openOcdStartedAt = Date.now();
            const options = {
                executable,
                probe,
                target,
                cwd,
                transport: this.vscode.workspace.getConfiguration("emberprobe").get("transport", "auto"),
                ...connection
            };
            router?.assertOperationCurrent(chipResolved, "chipInfo");
            const info = await this.chipInfo.readChipInfo(this.vscode, options, (event) => {
                if (event?.stage === "raw") {
                    diagnostics = event;
                    openOcdMs = Date.now() - openOcdStartedAt;
                }
            });
            openOcdMs = Date.now() - openOcdStartedAt;
            const saveStartedAt = Date.now();
            if (!lease.released && (info.cpuid || info.core || info.idcode || info.uid))
                await this.recordSuccess(connection);
            saveMs = Date.now() - saveStartedAt;
            info.readAt = new Date().toISOString();
            this.info = info;
            this.infoConnection = resolvedConnectionIdentity(options);
            this.infoBackend = chipResolved?.backend;
            this.infoGeneration = chipResolved?.generation;
            this.post({ state: "ready", key: "chip.done" }, info);
            this.onDiagnostics(diagnosticReport(), info);
            return info;
        } catch (error) {
            this.post({
                state: "error",
                key: error.i18nKey,
                params: error.i18nParams,
                message: error.message || String(error),
                diagnostic: serializeError(error)
            });
            if (configMs !== null) this.onDiagnostics(diagnosticReport(), null);
            if (forAgent) throw error;
            return null;
        } finally {
            lease?.release();
        }
    }

    // An Agent caller (forAgent) receives every refusal and failure as an error and never gets the interactive
    // probe picker; the sidebar keeps reporting them as notices.
    async control(action, forAgent = false) {
        if (!["pause", "continue", "reset"].includes(action))
            throw Object.assign(new Error(`Unsupported target action: ${action}`), { code: "CHIP_ACTION_INVALID" });
        const router = this.getBackendRouter();
        let operation;
        try {
            operation = router?.requireOperation("targetControl");
        } catch (error) {
            this.post({
                state: "error",
                key: error.i18nKey,
                params: error.i18nParams,
                message: error.message || String(error),
                diagnostic: serializeError(error)
            });
            if (forAgent) throw error;
            return null;
        }
        if (!this.info) return this.rejectBusy("chip.notRead", "CHIP_NOT_READ", forAgent);
        if (this.running) return this.rejectBusy("chip.reading", "CHIP_READ_RUNNING", forAgent);
        if (this.coordinator.isActive("download")) return this.rejectBusy("chip.busyDownload", "PROBE_BUSY", forAgent);
        if (this.coordinator.isActive("liveWatch")) return this.rejectBusy("chip.busyLive", "PROBE_BUSY", forAgent);
        if (this.coordinator.isActive("agentRead")) return this.rejectBusy("chip.busyAgent", "PROBE_BUSY", forAgent);
        if (this.coordinator.isActive("debugStart") || this.isDebugActive())
            return this.rejectBusy("chip.busyDebug", "PROBE_BUSY", forAgent);
        if (operation && (this.infoBackend !== operation.backend || this.infoGeneration !== operation.generation))
            return this.rejectBusy("chip.readAgain", "CHIP_INFO_STALE", forAgent);
        const custom = operation && operation.backend.id !== "openocd";
        const probe = this.context.workspaceState.get(this.cacheKeys.debugger) || this.infoConnection?.probe;
        const target = this.context.workspaceState.get(this.cacheKeys.mcuCore);
        if (!custom && (!probe || !target)) return this.rejectBusy("chip.needConfig", "CONFIG_INCOMPLETE", forAgent);
        if (!custom && (probe !== this.infoConnection?.probe || target !== this.infoConnection?.target))
            return this.rejectBusy("chip.readAgain", "CHIP_INFO_STALE", forAgent);
        let lease;
        let transitioned = false;
        try {
            await this.yieldRtt?.("chipInfo");
            lease = this.coordinator.acquire("chipInfo");
            this.post({ state: "reading", key: "chip.controlling" });
            const options = custom
                ? await this.customOptions(operation.backend, !forAgent)
                : await this.openOcdControlOptions(probe, target, !forAgent);
            if (lease.released || this.isDebugActive())
                throw Object.assign(new Error(this.t("chip.busyDebug")), {
                    i18nKey: "chip.busyDebug",
                    code: "PROBE_BUSY"
                });
            router?.assertOperationCurrent(operation, "targetControl");
            const identity = custom
                ? backendConnectionIdentity(operation.backend, options)
                : resolvedConnectionIdentity(options);
            assertWriteIdentity(identity);
            this.assertControlIdentity(identity);
            const result = custom
                ? await operation.facet.control(options, action)
                : await this.chipInfo.controlTarget(options, action);
            transitioned = true;
            // Show the verified transition even if the subsequent full information read fails.
            this.info = {
                ...this.info,
                targetState: result.state,
                haltReason: "",
                pc: "",
                sp: "",
                lr: "",
                stateError: "",
                readAt: new Date().toISOString()
            };
            this.post(null, this.info);
            router?.assertOperationCurrent(operation, "chipInfo");
            const info = custom
                ? await operation.facet.read(options)
                : await this.chipInfo.readChipInfo(this.vscode, options);
            info.readAt = new Date().toISOString();
            this.info = info;
            this.post({ state: "ready", key: "chip.done" }, info);
            return info;
        } catch (error) {
            this.post({
                state: "error",
                key: error.i18nKey,
                params: error.i18nParams,
                message: error.message || String(error),
                diagnostic: serializeError(error)
            });
            if (!forAgent) return null;
            // The action already took effect: report the verified state, not a failure an Agent might retry.
            if (transitioned)
                return { ...this.info, refreshError: { code: error.code || "", message: error.message || "" } };
            throw error;
        } finally {
            lease?.release();
        }
    }

    async openOcdControlOptions(probe, target, interactive) {
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const executable = await this.resolveExecutable(config.get("openocdPath", "openocd"));
        if (!executable)
            throw Object.assign(new Error(this.t("chip.notReady")), {
                i18nKey: "chip.notReady",
                code: "OPENOCD_NOT_READY"
            });
        const { cwd } = this.commandContext();
        const connection = await this.prepareConnection?.({ executable, probe, target }, interactive);
        return { executable, probe, target, cwd, transport: config.get("transport", "auto"), ...connection };
    }
}

module.exports = { ChipInfoService };
