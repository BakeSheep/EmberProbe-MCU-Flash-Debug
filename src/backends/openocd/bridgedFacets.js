"use strict";
const fs = require("fs");
const path = require("path");
const { frontendConfiguration } = require("../../services/frontendSettings");

const { CACHE_KEYS } = require("../../cacheKeys");
const { inspectElf } = require("../../elfFile");
const { canonicalFileSync } = require("../../fileIdentity");
const { diagnosticForError } = require("../../agent/client");
const { assertObservedFlashIdentity } = require("../../flashAuthorization");
const { assertFlashTarget, flashSpeedKhz, requiresFlashBounds } = require("../../hardware/openocdFlash");
const { resolveOpenOcdAgentExecutable, executeOpenOcdFlashRun } = require("../../hardware/openocdFlashExec");
const {
    discoverTargetConfigs,
    matchesOpenOcdExecutable,
    resolveExecutablePath
} = require("../../hardware/openocdLaunch");
const {
    MIN_OPENOCD_VERSION,
    findNewestElf,
    inferTargetDetails,
    probeOpenOcdCompatibility
} = require("../../hardware/flashCommon");
const { normalizeAdapterSpeed } = require("../../hardware/probeConnection");
const openocdScripts = require("../../openocdScripts");
const { OpenOcdRttTransport } = require("./rttTransport");

const DEFAULT_BRIDGED_PROBE = "cmsis-dap-tcp.cfg";

function exitUnconfirmedError(message, cause = undefined) {
    return Object.assign(new Error(message), {
        code: "PROBE_EXIT_UNCONFIRMED",
        category: "resource_conflict",
        retryable: true,
        ...(cause ? { cause } : {})
    });
}

/**
 * Wraps an inner OpenOCD debug controller or RTT session with an on-demand TCP DAP bridge endpoint,
 * using a single lifecycle state machine to guarantee teardown, prevent late startup resurrection,
 * share concurrent stop calls, and preserve unclosed handles for retries on unconfirmed exit.
 */
class BridgedOpenOcdWrapper {
    constructor(options, handlers, { openEndpoint, createInner, workerFactoryId = "openocd" }) {
        const resolvedFactoryId = options?.workerFactoryId || workerFactoryId || "openocd";
        this.options = { ...options, workerFactoryId: resolvedFactoryId, recordConnectionSuccess: false };
        this.handlers = handlers || {};
        this._openEndpoint = openEndpoint;
        this._createInner = createInner;
        this._workerFactoryId = resolvedFactoryId;
        this._endpoint = null;
        this._inner = null;
        this._openingPromise = null;
        this._startPromise = null;
        this._stopPromise = null;
        this._stopRequested = false;
        this._disconnectNotified = false;
        this.state = "new";
        this.stopped = false;
        this.ready = false;
        this.samplingEnabled = false;
        this.capabilities = {
            read: true,
            runtimeRead: true,
            write: true,
            peripherals: true,
            rtt: true,
            recordConnectionSuccess: false
        };
    }

    start() {
        if (this.state === "starting" && !this._stopRequested) return this._startPromise;
        if (this._stopRequested || this.state !== "new") {
            return Promise.reject(
                Object.assign(new Error("Bridged OpenOCD session was stopped or already started"), {
                    code: "BRIDGE_SESSION_STOPPED"
                })
            );
        }
        this.state = "starting";
        this._startPromise = (async () => {
            let endpoint;
            let opening;
            try {
                opening = Promise.resolve(this._openEndpoint(this.options));
            } catch (error) {
                opening = Promise.reject(error);
            }
            this._openingPromise = opening;
            try {
                endpoint = await opening;
            } finally {
                if (this._openingPromise === opening) this._openingPromise = null;
            }
            if (endpoint && !this._endpoint) this._endpoint = endpoint;
            if (this._stopRequested) {
                this.ready = false;
                await this.stop({ discardPending: true }).catch(() => {});
                throw Object.assign(new Error("Bridged OpenOCD session stopped during bridge setup"), {
                    code: "BRIDGE_START_CANCELLED"
                });
            }
            const innerOptions = {
                ...this.options,
                workerFactoryId: this._workerFactoryId,
                probe: endpoint.probe || this.options.probe || DEFAULT_BRIDGED_PROBE,
                ...(endpoint.probeDisplay ? { probeDisplay: endpoint.probeDisplay } : {}),
                transport: endpoint.transport || this.options.transport || "swd",
                cmsisDapTcp: {
                    host: endpoint.host,
                    port: endpoint.port,
                    ...(endpoint.minTimeoutMs ? { minTimeoutMs: endpoint.minTimeoutMs } : {})
                },
                backendKind: "tcp",
                ...(endpoint.resetConfig !== undefined ? { resetConfig: endpoint.resetConfig } : {}),
                recordConnectionSuccess: false
            };
            this.options = innerOptions;
            try {
                const inner = this._createInner(innerOptions, {
                    ...this.handlers,
                    onDisconnect: (err) => {
                        this.ready = false;
                        this.samplingEnabled = false;
                        if (!this._stopRequested) {
                            void this.stop({ discardPending: true }).catch(() => {});
                        }
                        if (!this._disconnectNotified) {
                            this._disconnectNotified = true;
                            this.handlers.onDisconnect?.(err);
                        }
                    }
                });
                this._inner = inner;
                if (this._stopRequested) {
                    throw Object.assign(new Error("Bridged OpenOCD session stopped before inner start"), {
                        code: "BRIDGE_START_CANCELLED"
                    });
                }
                const result = await inner.start();
                if (this._stopRequested) {
                    throw Object.assign(new Error("Bridged OpenOCD session stopped during inner start"), {
                        code: "BRIDGE_START_CANCELLED"
                    });
                }
                this.ready = true;
                this.stopped = false;
                this.state = "ready";
                if (inner.capabilities) this.capabilities = { ...inner.capabilities, recordConnectionSuccess: false };
                return result;
            } catch (error) {
                this.ready = false;
                if (this.state === "starting") this.state = "failed";
                await this.stop({ discardPending: true }).catch(() => {});
                throw error;
            }
        })();
        return this._startPromise;
    }

    async _closeEndpoint() {
        const endpoint = this._endpoint;
        if (!endpoint) return { closed: true, error: null };
        if (typeof endpoint.close !== "function") {
            this._endpoint = null;
            return { closed: true, error: null };
        }
        try {
            const closed = (await endpoint.close()) !== false;
            if (closed) this._endpoint = null;
            return { closed, error: null };
        } catch (error) {
            return { closed: false, error };
        }
    }

    stop(...args) {
        this._stopRequested = true;
        this.ready = false;
        this.samplingEnabled = false;
        if (this._stopPromise) return this._stopPromise;
        if (this.state === "stopped" && !this._inner && !this._endpoint && !this._openingPromise) {
            this.stopped = true;
            return Promise.resolve(true);
        }
        this.state = "stopping";
        this._stopPromise = (async () => {
            if (this._openingPromise) {
                try {
                    const late = await this._openingPromise;
                    if (late && !this._endpoint) this._endpoint = late;
                } catch {
                    // Opening itself failed; no endpoint handle to close.
                }
            }
            let innerClosed = true;
            let innerError = null;
            const inner = this._inner;
            if (inner) {
                if (typeof inner.stop !== "function") {
                    this._inner = null;
                } else {
                    try {
                        innerClosed = (await inner.stop(...args)) !== false;
                        if (innerClosed) this._inner = null;
                    } catch (error) {
                        innerClosed = false;
                        innerError = error;
                    }
                }
            }
            const { closed: endpointClosed, error: endpointError } = await this._closeEndpoint();
            if (innerClosed && endpointClosed && !this._inner && !this._endpoint) {
                this.state = "stopped";
                this.stopped = true;
                return true;
            }
            this.state = "stop-failed";
            this.stopped = false;
            throw exitUnconfirmedError(
                "Bridged OpenOCD session or endpoint exit could not be confirmed",
                innerError || endpointError || undefined
            );
        })().finally(() => {
            this._stopPromise = null;
        });
        return this._stopPromise;
    }

    get targetEpoch() {
        return this._inner?.targetEpoch ?? 0;
    }

    stats() {
        return this._inner?.stats?.() || {};
    }

    setWatch(...args) {
        return this._inner?.setWatch?.(...args);
    }

    setSamplingPlan(...args) {
        return this._inner?.setSamplingPlan?.(...args);
    }

    setIntervalMs(...args) {
        return this._inner?.setIntervalMs?.(...args);
    }

    setSamplingEnabled(enabled) {
        this.samplingEnabled = Boolean(enabled);
        return this._inner?.setSamplingEnabled?.(enabled);
    }

    setDeliveryHold(...args) {
        return this._inner?.setDeliveryHold?.(...args);
    }

    setPauseReason(...args) {
        return this._inner?.setPauseReason?.(...args);
    }

    invalidateTarget(...args) {
        return this._inner?.invalidateTarget?.(...args);
    }

    readOnce(...args) {
        return this._inner?.readOnce?.(...args);
    }

    writeAndVerify(...args) {
        return this._inner?.writeAndVerify?.(...args);
    }

    peripheralTransaction(...args) {
        return this._inner?.peripheralTransaction?.(...args);
    }

    readDescriptor(...args) {
        return this._inner?.readDescriptor?.(...args);
    }

    rttControl(...args) {
        return this._inner?.rttControl?.(...args);
    }

    waitForIdle(...args) {
        return this._inner?.waitForIdle?.(...args);
    }

    waitForExit(...args) {
        return this._inner?.waitForExit?.(...args);
    }
}

function normalizeBridgedAuthorizationIdentity(backendId, request, identity = {}) {
    if ([identity?.backend, identity?.backendId].some((id) => id !== undefined && id !== backendId))
        throw Object.assign(new Error("Bridge identity belongs to another backend"), {
            code: "FLASH_CONFIRMATION_INVALID"
        });
    const selection = identity?.selectionIdentity || null;
    const probeSerial = String(identity?.probeSerial || selection?.serial || "").trim();
    const deviceId = String(identity?.deviceId || selection?.deviceId || "").trim();
    const remoteIdentity = String(
        identity?.remoteIdentity ||
            identity?.logicalEndpoint ||
            selection?.remoteIdentity ||
            selection?.logicalEndpoint ||
            ""
    ).trim();
    const endpoint = String(identity?.endpoint || selection?.endpoint || "").trim();
    const transportKind = String(identity?.transportKind || selection?.kind || "tcp").trim() || "tcp";
    const endpointEphemeral = identity?.endpointEphemeral === true || selection?.ephemeral === true;
    const hasVerifiedDevice = Boolean(probeSerial || deviceId || remoteIdentity);
    const anonymous = identity?.anonymous === true || selection?.anonymous === true || !hasVerifiedDevice;
    return {
        backend: String(identity?.backend || backendId),
        bridged: true,
        transportKind,
        openocd: identity?.openocd ?? request.openocd,
        probe: identity?.probe ?? request.probe,
        target: identity?.target ?? request.target,
        transport: identity?.transport ?? request.transport,
        probeSerial,
        ...(deviceId ? { deviceId } : {}),
        ...(remoteIdentity ? { remoteIdentity } : {}),
        endpoint,
        ...(endpointEphemeral ? { endpointEphemeral: true } : {}),
        ...(selection ? { selectionIdentity: selection } : {}),
        ...(identity?.settingsFingerprint !== undefined ? { settingsFingerprint: identity.settingsFingerprint } : {}),
        adapterSpeedKhz: normalizeAdapterSpeed(identity?.adapterSpeedKhz ?? request.adapterSpeedKhz ?? 0),
        anonymous
    };
}

function extractObservedEndpointIdentity(endpoint, authorizedPlan = {}) {
    if (!endpoint || typeof endpoint !== "object") return {};
    const observed = {};
    const selection = endpoint.selectionIdentity || null;
    if (endpoint.target !== undefined && endpoint.target !== "") observed.target = String(endpoint.target);
    const deviceId = endpoint.deviceId ?? selection?.deviceId;
    if (deviceId !== undefined && deviceId !== "") observed.deviceId = String(deviceId);
    const probeSerial = endpoint.probeSerial ?? endpoint.serial ?? selection?.serial;
    if (probeSerial !== undefined && probeSerial !== "") observed.probeSerial = String(probeSerial);
    const remoteIdentity =
        endpoint.remoteIdentity ?? endpoint.logicalEndpoint ?? selection?.remoteIdentity ?? selection?.logicalEndpoint;
    if (remoteIdentity !== undefined && remoteIdentity !== "") observed.remoteIdentity = String(remoteIdentity);
    const observedEndpoint = endpoint.endpoint ?? selection?.endpoint;
    if (observedEndpoint !== undefined && observedEndpoint !== "") observed.endpoint = String(observedEndpoint);
    if (endpoint.anonymous === true || selection?.anonymous === true) observed.anonymous = true;
    if (authorizedPlan?.selectionIdentity && selection) observed.selectionIdentity = selection;
    return observed;
}

function buildBridgedFlashOptions(endpoint, probeConfig, flashPolicy, base = {}) {
    return {
        probe: endpoint.probe || probeConfig,
        ...(endpoint.probeDisplay ? { probeDisplay: endpoint.probeDisplay } : {}),
        transport: endpoint.transport || "swd",
        cmsisDapTcp: {
            host: endpoint.host,
            port: endpoint.port,
            ...(endpoint.minTimeoutMs ? { minTimeoutMs: endpoint.minTimeoutMs } : {})
        },
        resetConfig: endpoint.resetConfig ?? flashPolicy.resetConfig ?? "none",
        backendKind: "tcp",
        allowFlashSpeedBoost: flashPolicy.allowFlashSpeedBoost === true,
        ...(flashPolicy.flashSpeedKhz ? { flashSpeedKhz: flashPolicy.flashSpeedKhz } : {}),
        allowHighRtt: flashPolicy.allowHighRtt === true,
        skipWorkAreaBackup: flashPolicy.skipWorkAreaBackup === true,
        adapterSpeedKhz: normalizeAdapterSpeed(base.adapterSpeedKhz || 0),
        recordConnectionSuccess: false,
        ...(endpoint.selectionIdentity ? { selectionIdentity: endpoint.selectionIdentity } : {})
    };
}

async function planBridgedAgentFlash({
    backendId,
    probeConfig,
    checkPlanReady,
    planOptions,
    configured,
    resolveOpenOcd,
    resolveLaunch,
    check
}) {
    const root = planOptions.workspace;
    const notes = [];
    const diagnostics = [];
    const sources = {
        elf: planOptions.elf ? "explicit" : configured?.elf ? "config" : "none",
        target: planOptions.target ? "explicit" : configured?.mcu ? "config" : "none",
        probe: "backend",
        openocd: "config",
        transport: "backend",
        probeSerial: "none",
        adapterSpeedKhz: planOptions["adapter-speed-khz"] !== undefined ? "explicit" : "config"
    };
    const adapterSpeedKhz = normalizeAdapterSpeed(planOptions["adapter-speed-khz"] ?? configured?.adapterSpeedKhz ?? 0);
    let openocd = "";
    try {
        const resolved = await resolveOpenOcd(configured?.openocdPath);
        openocd = resolveExecutablePath(resolved);
        if (planOptions.openocd && !matchesOpenOcdExecutable(planOptions.openocd, configured?.openocdPath, openocd)) {
            throw Object.assign(new Error("Agent OpenOCD must match the configured executable"), {
                code: "OPENOCD_EXECUTABLE_MISMATCH"
            });
        }
    } catch (error) {
        openocd = "";
        diagnostics.push(diagnosticForError(error, { operation: "openocd.launch" }));
        notes.push(error.message);
    }
    let elf = String(planOptions.elf || configured?.elf || "");
    if (elf && !path.isAbsolute(elf)) elf = path.resolve(root, elf);
    let target = String(planOptions.target || configured?.mcu || "");
    const inferred = !target || !elf ? inferTargetDetails(root) : null;
    if (!target && inferred) {
        target = inferred.target;
        if (!target && openocd && inferred.boardTarget && discoverTargetConfigs(openocd).includes(inferred.boardTarget))
            target = inferred.boardTarget;
        sources.target = target ? "auto" : "none";
        if (!target && inferred.candidates.length > 1)
            notes.push(`Multiple MCU targets detected (${inferred.candidates.join(", ")}). Specify target explicitly.`);
    }
    if (!elf && inferred) {
        elf = findNewestElf(root, { target, arch: target ? "" : inferred.arch, projectDir: inferred.projectDir });
        sources.elf = elf ? "auto" : "none";
    }
    const checkCompatibilityFn = check || probeOpenOcdCompatibility;
    const openocdCheck = openocd ? await checkCompatibilityFn(openocd) : { compatible: false, version: "" };
    if (openocd && !openocdCheck.compatible) {
        const detected = openocdCheck.version ? ` ${openocdCheck.version}` : " with an unknown version";
        notes.push(`OpenOCD${detected} is incompatible; EmberProbe requires ${MIN_OPENOCD_VERSION} or newer.`);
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
    } else {
        notes.push("Select an ELF in EmberProbe or pass elf.");
    }
    let scriptsReady = false;
    if (openocd && target) {
        try {
            const launchFn = resolveLaunch || openocdScripts.resolveOpenOcdLaunch;
            const launch = launchFn(openocd, probeConfig, target, "swd");
            if (planOptions.program) assertFlashTarget(launch.executable, target);
            scriptsReady = true;
        } catch (error) {
            diagnostics.push(diagnosticForError(error, { operation: "openocd.launch" }));
            notes.push(error.message);
        }
    } else if (!target) {
        notes.push("Select a target MCU in EmberProbe or pass target.");
    }
    const requestedTransport = String(planOptions.transport || "")
        .trim()
        .toLowerCase();
    if (requestedTransport && requestedTransport !== "auto" && requestedTransport !== "swd") {
        notes.push("Bridged backend only supports SWD transport.");
    }
    const requestedSerial = String(planOptions["probe-serial"] || "").trim();
    if (requestedSerial) {
        notes.push("Bridged backend does not accept a USB probe serial override.");
    }
    if (typeof checkPlanReady === "function") {
        const readiness = await checkPlanReady(planOptions, configured);
        if (readiness && readiness.ready === false && readiness.message) {
            notes.push(readiness.message);
        }
    }
    return {
        workspace: root,
        backend: backendId,
        backendKind: "tcp",
        bridged: true,
        usesOpenOcdScripts: true,
        transport: "swd",
        probeSerial: "",
        adapterSpeedKhz,
        elf,
        elfSha256,
        elfMtimeUtc,
        target,
        probe: probeConfig,
        openocd,
        openocdVersion: openocdCheck.version,
        openocdCompatible: openocdCheck.compatible,
        minimumOpenocdVersion: MIN_OPENOCD_VERSION,
        ready: Boolean(elfSha256 && target && scriptsReady && openocdCheck.compatible && !notes.length),
        notes,
        sources,
        diagnostics
    };
}

function createBridgedFlashFacet(host, config, currentConfig) {
    const {
        vscode,
        backendId,
        probeConfig = DEFAULT_BRIDGED_PROBE,
        prepareConnection,
        withEndpoint,
        buildAuthorizationIdentity,
        flashPolicy = {}
    } = config;
    async function expectedIdentity(request, prepared, backend) {
        const identity =
            typeof buildAuthorizationIdentity === "function"
                ? await buildAuthorizationIdentity(request, prepared)
                : backend?.connectionIdentity?.({ ...prepared, target: request.target }) || prepared;
        return normalizeBridgedAuthorizationIdentity(backendId, request, identity);
    }
    async function checkEndpoint(endpoint, plan, prepared) {
        if (
            typeof config.verifyEndpointIdentity === "function" &&
            (await config.verifyEndpointIdentity(endpoint, structuredClone(plan), prepared)) !== true
        ) {
            throw Object.assign(new Error("The bridge rejected the opened target"), {
                code: "FLASH_CONFIRMATION_INVALID"
            });
        }
        return extractObservedEndpointIdentity(endpoint, plan);
    }
    const toFlashOpts = (endpoint, base) => buildBridgedFlashOptions(endpoint, probeConfig, flashPolicy, base);
    return {
        supportsAgentFlash: true,
        planAgentFlash(planOptions, ctx) {
            return planBridgedAgentFlash({
                backendId,
                probeConfig,
                checkPlanReady: config.checkPlanReady,
                planOptions,
                ...ctx
            });
        },
        async prepareDownload({ elfPath, cwd, config: cfg, assertActive }) {
            const executable = await host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
            if (!executable) return { warnKey: "notice.openocdRequired" };
            const mcuCore = host._context?.workspaceState?.get(CACHE_KEYS.mcuCore);
            if (!elfPath || !mcuCore) return { warnKey: "msg.configIncomplete" };
            return {
                options: {
                    backend: backendId,
                    executable,
                    elf: elfPath,
                    target: mcuCore,
                    adapterSpeedKhz: normalizeAdapterSpeed(cfg.get("adapterSpeedKhz", 0)),
                    onDownloaded: (image) => host._firmwareRecord.record(image),
                    assertActive,
                    cwd
                }
            };
        },
        async download(options, onProgress) {
            const cfg = currentConfig();
            const executable =
                options.executable || (await host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd")));
            if (!executable) {
                throw Object.assign(new Error("OpenOCD is not available"), {
                    code: "OPENOCD_NOT_READY",
                    i18nKey: "notice.openocdRequired"
                });
            }
            const target = options.target || host._context?.workspaceState?.get(CACHE_KEYS.mcuCore);
            if (!options.elf || !target) {
                throw Object.assign(new Error("Select ELF and target before flashing"), {
                    code: "CONFIG_INCOMPLETE",
                    i18nKey: "msg.configIncomplete"
                });
            }
            options.assertActive?.();
            const request = { ...options, target, probe: probeConfig, transport: "swd", openocd: executable };
            const prepared = await prepareConnection(request);
            options.assertActive?.();
            const plan = await expectedIdentity(request, prepared, host._backendRouter?.getBackend?.(backendId));
            options.assertActive?.();
            return withEndpoint(prepared, async (endpoint) => {
                options.assertActive?.();
                assertObservedFlashIdentity(plan, await checkEndpoint(endpoint, plan, prepared));
                options.assertActive?.();
                const flashOpts = toFlashOpts(endpoint, {
                    adapterSpeedKhz: options.adapterSpeedKhz ?? cfg.get("adapterSpeedKhz", 0)
                });
                const downloadFn =
                    typeof host._flashService.downloadOpenOcd === "function"
                        ? host._flashService.downloadOpenOcd.bind(host._flashService)
                        : host._flashService.download.bind(host._flashService);
                return downloadFn(
                    vscode,
                    {
                        ...options,
                        backend: "openocd",
                        executable,
                        target,
                        ...flashOpts,
                        prepare: async () => flashOpts
                    },
                    onProgress
                );
            });
        },
        async prepareAgentRequest(params, { configured, resolveOpenOcd }) {
            const executable = await resolveOpenOcdAgentExecutable(params, { configured, resolveOpenOcd });
            return {
                backend: backendId,
                executable,
                openocd: executable,
                probe: probeConfig,
                target: params.target ?? configured.mcu,
                transport: "swd",
                probeSerial: "",
                adapterSpeedKhz: params.adapterSpeedKhz ?? configured.adapterSpeedKhz
            };
        },
        /**
         * @param {any} request
         * @param {{ backend?: any, onPrepared?: (prepared: any) => void }} [ctx]
         */
        async prepareAgentIdentity(request, { backend, onPrepared } = {}) {
            const prepared = await prepareConnection(request);
            onPrepared?.(prepared);
            return expectedIdentity(request, prepared, backend);
        },
        async executeAgentFlash({
            request,
            prepared,
            authorizedPlan,
            verifyAuthorizedIdentity,
            snapshot,
            verify,
            resolveLaunch,
            check,
            run,
            assertCurrent
        }) {
            const launch = resolveLaunch(request.executable, request.probe, request.target, request.transport);
            const compatible = await check(launch.executable);
            if (!compatible.compatible) throw new Error(`Incompatible OpenOCD ${compatible.version}`);
            assertCurrent();
            if (!authorizedPlan || typeof verifyAuthorizedIdentity !== "function" || prepared == null)
                throw Object.assign(new Error("An authorized bridge plan is required"), {
                    code: "PROBE_IDENTITY_UNVERIFIED"
                });
            const activePrepared = prepared;
            assertCurrent();
            return withEndpoint(activePrepared, async (endpoint) => {
                assertCurrent();
                verifyAuthorizedIdentity(await checkEndpoint(endpoint, authorizedPlan, activePrepared));
                const active = toFlashOpts(endpoint, { adapterSpeedKhz: request.adapterSpeedKhz });
                assertCurrent();
                return executeOpenOcdFlashRun({
                    launch,
                    request,
                    connection: active,
                    snapshot,
                    verify,
                    skipWorkAreaBackup: active.skipWorkAreaBackup === true,
                    run,
                    recordConnection: null
                });
            });
        }
    };
}

function createBridgedDebugFacet(config, currentConfig) {
    const {
        backendId,
        probeConfig = DEFAULT_BRIDGED_PROBE,
        prepareConnection,
        openEndpoint,
        debugPolicy = {}
    } = config;
    if (!openEndpoint) return null;
    return {
        mode: "gdb-server",
        usesOpenOcd: true,
        capabilities: Object.freeze({
            requiresFlashConfirmationBeforeLaunch: true,
            multicore: true,
            rtos: true,
            dataBreakpoints: true,
            supportsRestart: true,
            runtimeRead: true,
            supportsMonitorCommands: true,
            preProgrammedByServer: false
        }),
        resolveProbeConfig() {
            return probeConfig;
        },
        validateConfig(configuration, serverOptions) {
            if (configuration?.servertype === "external")
                throw new Error("Use an explicit F5 external attach configuration");
            return serverOptions;
        },
        resolveLaunch(executable, _probe, target, transport, scriptsMod = openocdScripts) {
            return scriptsMod.resolveOpenOcdLaunch(executable, probeConfig, target, transport || "swd");
        },
        async prepareConnection(request = {}) {
            const prepared = await prepareConnection(request);
            const cfg = currentConfig();
            return {
                ...prepared,
                probe: probeConfig,
                transport: "swd",
                resetConfig: debugPolicy.resetConfig ?? "none",
                backendKind: "tcp",
                allowFlashSpeedBoost: debugPolicy.allowFlashSpeedBoost === true,
                ...(debugPolicy.flashSpeedKhz ? { flashSpeedKhz: debugPolicy.flashSpeedKhz } : {}),
                allowHighRtt: debugPolicy.allowHighRtt === true,
                adapterSpeedKhz: normalizeAdapterSpeed(cfg?.get?.("adapterSpeedKhz", 0)),
                recordConnectionSuccess: false
            };
        },
        createServer(options, handlers, overrides = {}) {
            const Controller =
                overrides.OpenOcdDebugController ||
                config.OpenOcdDebugController ||
                require("../../services/debugServerController").OpenOcdDebugController;
            return new BridgedOpenOcdWrapper({ ...options, backendId, workerFactoryId: "openocd" }, handlers, {
                openEndpoint,
                workerFactoryId: "openocd",
                createInner: (innerOpts, innerHandlers) => new Controller(innerOpts, innerHandlers)
            });
        },
        allocatePorts(count, excluded, allocatorOverride) {
            const alloc =
                allocatorOverride ||
                config.allocateDebugPorts ||
                require("../../services/debugServerController").allocateDebugPorts;
            return alloc(count, excluded);
        },
        decorateLaunchConfig(debugConfig, serverOptions, target) {
            debugConfig.__emberprobeCapabilities = {
                dataBreakpoints: true,
                rtos: true,
                supportsRestart: true,
                preProgrammedByServer: false
            };
            if (debugConfig.request === "launch" && serverOptions) {
                debugConfig.__emberprobeDownloadSpeedKhz = flashSpeedKhz(serverOptions);
                if (Number(serverOptions.adapterSpeedKhz) > 0) debugConfig.__emberprobeExplicitDownloadSpeed = true;
                if (serverOptions.allowHighRtt === true) debugConfig.__emberprobeAllowHighRtt = true;
                debugConfig.__emberprobeBackendKind = "tcp";
                if (requiresFlashBounds(target)) debugConfig.__emberprobeFlashBounds = true;
            }
            return debugConfig;
        }
    };
}

function createBridgedRttFacet(host, config, currentConfig) {
    const { backendId, probeConfig = DEFAULT_BRIDGED_PROBE, prepareConnection, openEndpoint, rttPolicy = {} } = config;
    if (!openEndpoint) return null;
    return {
        transportKind: "tcp",
        stopsIncompatibleSampling: true,
        createTransport(options) {
            return new OpenOcdRttTransport(options);
        },
        async prepareOwnSessionOptions(ctx = {}) {
            const mcuCore = host._context?.workspaceState?.get(CACHE_KEYS.mcuCore);
            if (!mcuCore) {
                throw Object.assign(new Error("Select the target MCU configuration before starting RTT"), {
                    code: "CONFIG_INCOMPLETE"
                });
            }
            const cfg = currentConfig();
            const executable = await host._resolveOpenOcdPath(cfg.get("openocdPath", "openocd"));
            if (!executable) {
                throw Object.assign(new Error("OpenOCD is not available"), {
                    code: "OPENOCD_NOT_READY"
                });
            }
            const prepared = await prepareConnection(ctx);
            const { cwd } = host._commandContext();
            const port = ctx.deferTclPort ? undefined : await host._resolveTclPort(cfg);
            return {
                ...prepared,
                backendId,
                workerFactoryId: "openocd",
                executable,
                isolated: true,
                transport: "swd",
                probe: probeConfig,
                target: mcuCore,
                resetConfig: rttPolicy.resetConfig ?? "none",
                backendKind: "tcp",
                adapterSpeedKhz: normalizeAdapterSpeed(cfg.get("adapterSpeedKhz", 0)),
                adaptiveAdapterSpeed: false,
                recordConnectionSuccess: false,
                cwd,
                port,
                intervalMs: 10000
            };
        },
        createOwnSession(options, handlers, SessionCtor) {
            const Ctor =
                SessionCtor || config.ManagedOpenOcdSession || require("../../liveWatch").ManagedOpenOcdSession;
            return new BridgedOpenOcdWrapper({ ...options, backendId, workerFactoryId: "openocd" }, handlers, {
                openEndpoint,
                workerFactoryId: "openocd",
                createInner: (innerOpts, innerHandlers) => new Ctor(innerOpts, innerHandlers)
            });
        }
    };
}

/**
 * Builds reusable OpenOCD-over-Bridge (`cmsis-dap-tcp.cfg`) flash, debug, and RTT facets for any
 * transport-bridged backend (wireless, serial, or network DAP) without altering normal USB OpenOCD defaults.
 */
function createBridgedOpenOcdFacets(host, config) {
    const currentConfig = () => frontendConfiguration(config.vscode);
    const flash = createBridgedFlashFacet(host, config, currentConfig);
    const debug = createBridgedDebugFacet(config, currentConfig);
    const rtt = createBridgedRttFacet(host, config, currentConfig);
    return {
        flash,
        ...(debug ? { debug } : {}),
        ...(rtt ? { rtt } : {})
    };
}

module.exports = {
    DEFAULT_BRIDGED_PROBE,
    BridgedOpenOcdWrapper,
    createBridgedOpenOcdFacets
};
