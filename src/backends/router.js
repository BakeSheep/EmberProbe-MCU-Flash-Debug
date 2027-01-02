"use strict";

const {
    HARDWARE_FEATURES,
    hasCompleteAgentFlashFacet,
    hasFlashDeploymentFacet,
    hasExternalFlashFacet,
    DEFAULT_SAMPLING_LIMITS,
    assertBackendSessionCurrent,
    backendError,
    normalizeEndpoint,
    normalizePassiveInventory,
    normalizeSamplingLimits
} = require("./contract");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { CACHE_KEYS } = require("../cacheKeys");
const { readExplicitSetting } = require("../services/hardwareBackend");

const DEFAULT_PRIMARY_BACKEND_ID = "openocd";
const DEFAULT_CONTRIBUTOR_TIMEOUT_MS = 1500;
const DEFAULT_PICKER_DETECT_TIMEOUT_MS = 800;

function freezeSnapshot(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const nested of Object.values(value)) freezeSnapshot(nested);
    }
    return value;
}

function passiveInventorySnapshot(inventory) {
    if (!inventory || typeof inventory !== "object") return undefined;
    try {
        return freezeSnapshot(
            structuredClone({
                available: inventory.available !== false,
                ...(inventory.serialAttachments ? { serialAttachments: inventory.serialAttachments } : {}),
                devices: Array.isArray(inventory.devices) ? inventory.devices : []
            })
        );
    } catch {
        // An inventory containing executable or uncloneable values stays host-side.
        return undefined;
    }
}

// Features without a standalone facet (e.g. paused DAP reads) require an explicit capability.
const OPERATIONS = {
    sampling: ["sampling", "prepareOptions", "createSession"],
    flash: ["flash", "download"],
    flashVerify: ["flash", "download"],
    flashDeployment: ["flash", "download", "prepareDeploymentIdentity"],
    externalFlash: ["flash", "download", "prepareDeploymentIdentity"],
    debug: ["debug", "createServer"],
    attachDebug: ["debug", "createServer"],
    rtt: ["rtt", "createTransport"],
    chipInfo: ["chipInfo", "read"],
    targetScan: ["discovery", "scanTargets"],
    targetControl: ["chipInfo", "read", "control"],
    faultRead: ["fault", "read"]
};

function normalizeCapabilityEntry(raw, backendId, supported) {
    const declared = typeof raw === "string" ? raw : raw?.state;
    const state =
        declared === "blocked" || declared === "unsupported"
            ? declared
            : supported && (raw === undefined || declared === "available")
              ? "available"
              : "unsupported";
    return {
        state,
        backend: backendId,
        providerId: backendId,
        reason: raw?.reason || null,
        action: raw?.action || null,
        ...(typeof raw?.area === "string" && raw.area ? { area: raw.area } : {})
    };
}

function createLazySystemInventory(context, timeoutMs, clock) {
    let inventoryPromise = null;
    return () => {
        if (context.systemInventory) return Promise.resolve(context.systemInventory);
        if (!inventoryPromise) {
            if (typeof context.scanSystemInventory !== "function") {
                inventoryPromise = Promise.resolve(context.cachedSystemInventory || null);
            } else {
                const scanJob = Promise.resolve()
                    .then(() => context.scanSystemInventory())
                    .catch(() => null);
                let timer;
                const scanLimit = new Promise((resolve) => {
                    timer = clock.schedule(() => resolve(null), Math.min(500, timeoutMs));
                    timer?.unref?.();
                });
                inventoryPromise = Promise.race([scanJob, scanLimit])
                    .then((scanned) => scanned || context.cachedSystemInventory || null)
                    .finally(() => {
                        if (timer != null) clock.cancel(timer);
                    });
            }
        }
        return inventoryPromise;
    };
}

/**
 * Probes probe-specific picker backends in parallel with bounded timeouts.
 * @param {any[]} pickerBackends
 * @param {Record<string, any>} [context]
 * @param {{ clock?: any, pendingDiscovery?: Map<string, Promise<any>> }} [runtime]
 * @returns {Promise<string[]>}
 */
async function detectConnectedPickerBackends(
    pickerBackends,
    context = {},
    { clock = SYSTEM_CLOCK, pendingDiscovery = new Map() } = {}
) {
    const timeoutMs =
        Number.isFinite(context.timeoutMs) && context.timeoutMs > 0
            ? Number(context.timeoutMs)
            : DEFAULT_PICKER_DETECT_TIMEOUT_MS;
    const candidates = (pickerBackends || []).filter(
        (backend) =>
            backend?.probeSpecific === true && typeof backend.facets?.discovery?.detectConnectedHardware === "function"
    );
    if (!candidates.length) return [];
    const probeContext = Object.freeze({
        timeoutMs,
        ...(context.systemInventory ? { systemInventory: context.systemInventory } : {}),
        getSystemInventory: createLazySystemInventory(context, timeoutMs, clock)
    });
    const results = await Promise.all(
        candidates.map(async (backend) => {
            const key = backend.id + ":detectConnectedHardware";
            let job = pendingDiscovery.get(key);
            if (!job) {
                job = Promise.resolve()
                    .then(() => backend.facets.discovery.detectConnectedHardware(probeContext))
                    .then((found) => found === true)
                    .catch(() => false)
                    .finally(() => {
                        if (pendingDiscovery.get(key) === job) pendingDiscovery.delete(key);
                    });
                pendingDiscovery.set(key, job);
            }
            let timer;
            const limit = new Promise((resolve) => {
                timer = clock.schedule(() => resolve(false), timeoutMs);
                timer?.unref?.();
            });
            try {
                return (await Promise.race([job, limit])) === true ? backend.id : null;
            } finally {
                if (timer != null) clock.cancel(timer);
            }
        })
    );
    return results.filter(Boolean);
}

class BackendRouter {
    /**
     * @param {{
     *   registry: any,
     *   workspaceState?: any,
     *   getConfig?: () => any,
     *   defaultBackendId?: string,
     *   isBusy?: () => boolean,
     *   getActiveOperations?: () => string[],
     *   onGenerationChanged?: (generation: number, info: { previous: string, requested: string }) => void,
     *   t?: (key: string, params?: Record<string, any>) => string,
     *   clock?: any
     * }} options
     */
    constructor(options) {
        this.registry = options.registry;
        this.getConfig = options.getConfig || (() => ({ get: (_key, fallback) => fallback }));
        this.workspaceState = options.workspaceState || null;
        this.defaultBackendId = options.defaultBackendId || DEFAULT_PRIMARY_BACKEND_ID;
        this.isBusy = options.isBusy || (() => false);
        this.getActiveOperations = options.getActiveOperations || (() => []);
        this.onGenerationChanged = options.onGenerationChanged || (() => {});
        this.t = options.t || ((key) => key);
        this.clock = options.clock || SYSTEM_CLOCK;
        this.requestedBackendId = this._readRequestedBackendId();
        this.activeBackendId = this.requestedBackendId;
        this.generation = 0;
        this.pendingDiscovery = new Map();
    }

    _readRequestedBackendId() {
        const config = this.getConfig();
        const explicit = readExplicitSetting(config, "backend");
        const value =
            explicit !== undefined
                ? explicit
                : this.workspaceState?.get?.(CACHE_KEYS.backend) ||
                  (typeof config?.get === "function"
                      ? config.get("backend", this.defaultBackendId)
                      : config?.backend || this.defaultBackendId);
        const candidate = typeof value === "string" ? value.trim() : "";
        const matched = candidate && this.registry.get(candidate);
        if (matched && matched.activationMode === "workspace-selected") return matched.id;
        if (this.registry.has(this.defaultBackendId)) return this.defaultBackendId;
        const primaries = this.registry.listByActivationMode("workspace-selected");
        return primaries[0]?.id || this.defaultBackendId;
    }

    observeConfiguration() {
        const requested = this._readRequestedBackendId();
        if (requested !== this.requestedBackendId) {
            const previous = this.requestedBackendId;
            this.requestedBackendId = requested;
            this.generation++;
            this.onGenerationChanged(this.generation, { previous, requested });
        }
        if (!this.isBusy()) this.activeBackendId = this.requestedBackendId;
        return this.generation;
    }

    invalidateGeneration() {
        this.generation++;
        this.onGenerationChanged(this.generation, {
            previous: this.requestedBackendId,
            requested: this.requestedBackendId
        });
        return this.generation;
    }

    currentGeneration() {
        return this.observeConfiguration();
    }

    activeBackend() {
        this.observeConfiguration();
        const backend = this.registry.get(this.activeBackendId) || this.registry.get(this.defaultBackendId);
        if (!backend) throw backendError("BACKEND_NOT_FOUND", `Active backend not registered: ${this.activeBackendId}`);
        return backend;
    }

    getBackend(id) {
        return this.registry.get(id);
    }

    listPickerBackends() {
        const listed =
            typeof this.registry.listPickerBackends === "function"
                ? this.registry.listPickerBackends()
                : this.registry
                      .list()
                      .filter((backend) =>
                          typeof backend.showInBackendPicker === "boolean"
                              ? backend.showInBackendPicker
                              : backend.activationMode === "workspace-selected"
                      )
                      .sort(
                          (a, b) =>
                              (Number.isFinite(b.pickerPriority) ? b.pickerPriority : b.priority) -
                                  (Number.isFinite(a.pickerPriority) ? a.pickerPriority : a.priority) ||
                              a.id.localeCompare(b.id)
                      );
        return listed.filter((backend) => {
            if (backend.activationMode === "workspace-selected") return true;
            if (backend.activationMode !== "auto-overlay") return false;
            const targetId = backend.overlayTargets?.[0];
            return Boolean(targetId && this.registry.get(targetId)?.activationMode === "workspace-selected");
        });
    }

    /**
     * Probes probe-specific picker backends in parallel with bounded timeouts to determine which
     * dedicated hardware adapters are currently connected.
     * @param {{
     *   timeoutMs?: number,
     *   systemInventory?: any,
     *   cachedSystemInventory?: any,
     *   scanSystemInventory?: (() => Promise<any>) | null
     * }} [context]
     * @returns {Promise<string[]>}
     */
    async detectConnectedBackends(context = {}) {
        return detectConnectedPickerBackends(this.listPickerBackends(), context, {
            clock: this.clock,
            pendingDiscovery: this.pendingDiscovery
        });
    }

    /**
     * @param {any} session
     * @param {{ probeConnectionService?: any, purpose?: string }} [options]
     */
    assertSessionCurrent(session, { probeConnectionService, purpose = "write" } = {}) {
        const backendId =
            session?.options?.backendId ||
            session?.backendId ||
            session?.options?.samplingBackend ||
            session?.options?.backend;
        const backend = backendId ? this.getBackend(backendId) : null;
        return assertBackendSessionCurrent(backend, session, { probeConnectionService, purpose });
    }

    /**
     * @param {Record<string, any>} [context]
     */
    samplingLimits(context = {}) {
        const primary = this.activeBackend();
        const base = normalizeSamplingLimits(primary.facets.sampling?.limits?.(context));
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter(
                (backend) =>
                    backend.facets.sampling &&
                    this._isOverlayAllowedForPrimary(backend, primary) &&
                    this._isOverlayCompatible(backend, activeOps)
            );
        let merged = { ...base };
        for (const overlay of overlays) {
            const overlayContext = { ...context, primaryBackend: primary };
            const available = overlay.facets.sampling.isAvailable?.(overlayContext);
            if (!available) continue;
            const extra = normalizeSamplingLimits(overlay.facets.sampling.limits?.(overlayContext));
            merged = {
                ...merged,
                minFrequencyHz: Math.min(merged.minFrequencyHz, extra.minFrequencyHz),
                maxFrequencyHz: Math.max(merged.maxFrequencyHz, extra.maxFrequencyHz),
                minIntervalMs: Math.min(merged.minIntervalMs, extra.minIntervalMs),
                maxIntervalMs: Math.max(merged.maxIntervalMs, extra.maxIntervalMs),
                minClockKhz: Math.min(merged.minClockKhz, extra.minClockKhz),
                maxClockKhz: Math.max(merged.maxClockKhz, extra.maxClockKhz)
            };
        }
        return normalizeSamplingLimits(merged);
    }

    /**
     * @param {Record<string, any>} [context]
     */
    status(context = {}) {
        const generation = this.observeConfiguration();
        const backend = this.activeBackend();
        const requested = this.requestedBackendId;
        const pending = requested !== backend.id;
        const declarations = new Map();
        const capabilities = Object.fromEntries(
            HARDWARE_FEATURES.map((feature) => {
                if (pending) {
                    return [
                        feature,
                        {
                            state: "blocked",
                            backend: backend.id,
                            providerId: backend.id,
                            reason: "backend.switchPending",
                            action: "stopProbeSession"
                        }
                    ];
                }
                return [feature, this._operation(feature, context, declarations).capability];
            })
        );
        return {
            type: "backendStatus",
            backend: backend.id,
            displayName: backend.displayName,
            requestedBackend: requested,
            pending,
            generation,
            transportKinds: [...backend.transportKinds],
            availableBackends: this.registry.listByActivationMode("workspace-selected").map((entry) => ({
                id: entry.id,
                displayName: entry.displayName,
                descriptionKey: entry.descriptionKey || "",
                transportKinds: [...entry.transportKinds]
            })),
            descriptionKey: backend.descriptionKey || "",
            autoDetectDescriptionKey: backend.autoDetectDescriptionKey || "",
            usesOpenOcdEnvironment: backend.usesOpenOcdEnvironment === true,
            usesLegacyHealthChannel: backend.usesLegacyHealthChannel === true,
            hideDebuggerRow: backend.hideDebuggerRow === true,
            debugRequiresFlashConfirmation:
                backend.facets?.debug?.capabilities?.requiresFlashConfirmationBeforeLaunch === true,
            configFields: typeof backend.configFields === "function" ? backend.configFields(context) || [] : [],
            samplingLimits: this.samplingLimits(context),
            capabilities
        };
    }

    /**
     * @param {string} feature
     * @param {Record<string, any>} [context]
     */
    _operation(feature, context, declarations = new Map()) {
        const spec = Object.hasOwn(OPERATIONS, feature) && OPERATIONS[feature];
        let route;
        if (feature === "rtt" && context.session) {
            const explicitId =
                context.session.options?.backendId ||
                context.session.backendId ||
                context.session.options?.backend ||
                context.session.options?.samplingBackend;
            let backend;
            if (explicitId) {
                backend = this.getBackend(explicitId);
                if (!backend)
                    throw backendError("BACKEND_NOT_FOUND", `Session backend ${explicitId} is not registered`);
            } else if (context.session.capabilities?.rtt === true && !context.session.capabilities?.rttTransport) {
                backend =
                    this.registry
                        .list()
                        .find(
                            (entry) =>
                                entry.activationMode !== "auto-overlay" &&
                                entry.facets?.rtt?.transportKind === "native-stream"
                        ) || this.activeBackend();
            } else {
                backend = this.activeBackend();
            }
            route = { backend, facet: backend.facets.rtt };
        } else {
            route = spec
                ? this.resolveFacet(spec[0], feature === "targetScan" ? { ...context, allowOverlay: false } : context)
                : { backend: this.activeBackend(), facet: null };
        }
        const { backend, facet } = route;
        if (!declarations.has(backend)) declarations.set(backend, backend.resolveCapabilities?.(context) || {});
        const raw = declarations.get(backend)[feature];
        let supported = spec ? spec.slice(1).every((method) => typeof facet?.[method] === "function") : !!raw;
        // Agent flash requires explicit opt-in AND the full request/identity/execution contract.
        if (feature === "flashVerify" || (feature === "flash" && context.agent)) {
            if (!hasCompleteAgentFlashFacet(facet)) supported = false;
        }
        if (feature === "flashDeployment" && !hasFlashDeploymentFacet(facet)) supported = false;
        if (feature === "externalFlash" && !hasExternalFlashFacet(facet)) supported = false;
        if (
            feature === "targetControl" &&
            typeof backend.connectionIdentity !== "function" &&
            typeof backend.facets.discovery?.prepareConnection !== "function"
        )
            supported = false;
        const capability = normalizeCapabilityEntry(raw, backend.id, HARDWARE_FEATURES.includes(feature) && supported);
        return { ...route, feature, generation: this.generation, capability };
    }

    requireOperation(feature, context = {}) {
        const active = this.activeBackend();
        const pending = active.id !== this.requestedBackendId;
        if (pending)
            throw backendError("PROBE_CONFIGURATION_BUSY", this.t("backend.switchPending"), {
                i18nKey: "backend.switchPending",
                details: { feature, backend: active.id, state: "blocked", action: "stopProbeSession" }
            });
        const operation = this._operation(feature, context);
        const { capability } = operation;
        if (capability.state === "available") return operation;
        const code = capability.state === "blocked" ? "BACKEND_BLOCKED" : "BACKEND_UNSUPPORTED";
        const message = capability.reason ? this.t(capability.reason) : `Feature ${feature} is ${capability.state}`;
        throw backendError(code, message, {
            ...(capability.reason ? { i18nKey: capability.reason } : {}),
            details: { ...capability, feature }
        });
    }

    assertAvailable(feature, context = {}) {
        return this.requireOperation(feature, context).capability;
    }

    assertOperationCurrent(operation, feature, context = {}) {
        this.assertGeneration(operation.generation);
        const active = this.requireOperation(feature, context);
        if (active.backend !== operation.backend || active.facet !== operation.facet)
            throw backendError("PROBE_CONFIGURATION_CHANGED", "The backend for this operation changed");
    }

    /**
     * @param {number} expectedGeneration
     * @param {string} [feature]
     * @param {Record<string, any>} [context]
     */
    assertGeneration(expectedGeneration, feature = "", context = {}) {
        if (expectedGeneration !== this.currentGeneration()) {
            throw backendError("PROBE_CONFIGURATION_CHANGED", "Backend configuration changed; retry the operation");
        }
        if (feature) this.assertAvailable(feature, context);
    }

    _isOverlayAllowedForPrimary(backend, primary) {
        const targets = backend?.overlayTargets;
        if (!Array.isArray(targets) || !targets.length) return false;
        return !!primary?.id && targets.includes(primary.id);
    }

    _isOverlayCompatible(backend, activeOperations) {
        for (const conflict of backend.exclusivity?.incompatibleWithActive || []) {
            if (activeOperations.has(conflict)) return false;
        }
        return true;
    }

    /**
     * Resolves the backend facet for an operation: evaluates eligible auto-overlay backends in priority order,
     * falling back to the active workspace primary backend.
     * @param {string} facetName
     * @param {Record<string, any>} [operationContext]
     */
    resolveFacet(facetName, operationContext = {}) {
        if (facetName === "sampling" && !operationContext.activeItems)
            operationContext = { ...operationContext, activeItems: [] };
        const primary = this.activeBackend();
        const activeOps = new Set(operationContext.activeOperations || this.getActiveOperations());
        const skipBackends = new Set(operationContext.skipBackends || []);

        if (operationContext.allowOverlay !== false) {
            const overlays = this.registry
                .listByActivationMode("auto-overlay")
                .filter(
                    (backend) =>
                        !skipBackends.has(backend.id) &&
                        !!backend.facets?.[facetName] &&
                        this._isOverlayAllowedForPrimary(backend, primary) &&
                        (facetName !== "sampling" ||
                            !activeOps.has("rtt") ||
                            typeof backend.facets.rtt?.createTransport === "function") &&
                        this._isOverlayCompatible(backend, activeOps)
                );
            const matchContext = { ...operationContext, activeOperations: [...activeOps] };
            let best = null;
            for (const overlay of overlays) {
                const match =
                    typeof overlay.match === "function"
                        ? overlay.match(facetName, matchContext, primary)
                        : typeof overlay.facets[facetName].canHandle === "function"
                          ? overlay.facets[facetName].canHandle(matchContext, primary)
                          : { eligible: true };
                const eligible = typeof match === "boolean" ? match : match?.eligible === true;
                if (!eligible) continue;
                const priority =
                    typeof match === "object" && Number.isFinite(match.priority) ? match.priority : overlay.priority;
                if (!best || priority > best.priority) {
                    best = {
                        backend: overlay,
                        facet: overlay.facets[facetName],
                        role: overlay.activationMode,
                        isOverlay: true,
                        fallbackBackend: primary,
                        match: typeof match === "object" ? match : { eligible: true },
                        priority
                    };
                }
            }
            if (best) return best;
        }

        const primaryFacet = primary.facets?.[facetName] || null;
        return {
            backend: primary,
            facet: primaryFacet,
            role: primary.activationMode,
            isOverlay: false,
            fallbackBackend: null,
            match: { eligible: !!primaryFacet },
            priority: primary.priority
        };
    }

    /**
     * @param {Record<string, any>} context
     * @param {any[]} [activeItems]
     */
    resolveSamplingBackend(context = {}, activeItems = []) {
        return this.resolveFacet("sampling", { ...context, activeItems });
    }

    /**
     * Checks whether an already-running overlay sampling session remains compatible with a changed plan.
     * @param {any} session
     * @param {Record<string, any>} context
     * @param {any[]} activeItems
     */
    canKeepSamplingSession(session, context = {}, activeItems = []) {
        const backendId = session?.options?.backendId || session?.backendId || session?.options?.backend;
        if (!backendId) return true;
        const backend = this.registry.get(backendId);
        if (!backend || backend.activationMode !== "auto-overlay") return true;
        if (!this._isOverlayAllowedForPrimary(backend, this.activeBackend())) return false;
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        if (activeOps.has("rtt") && session.capabilities?.rtt === false) return false;
        if (!this._isOverlayCompatible(backend, activeOps)) return false;
        const canKeep = backend.facets.sampling?.canKeepSession || backend.facets.sampling?.canHandle;
        if (typeof canKeep !== "function") return true;
        const result = canKeep({ ...context, session, activeItems }, this.activeBackend());
        return typeof result === "boolean" ? result : result?.eligible !== false;
    }

    /**
     * Checks whether a primary sampling session can upgrade to a higher-priority overlay for the current plan.
     * @param {any} session
     * @param {Record<string, any>} context
     * @param {any[]} activeItems
     */
    shouldUpgradeSamplingSession(session, context = {}, activeItems = []) {
        const currentId = session?.options?.backendId || session?.options?.backend || this.activeBackend().id;
        if (session?.options?.overlayFallbackFailed) return null;
        if ((context.activeOperations || this.getActiveOperations()).includes("rtt")) return null;
        const resolved = this.resolveSamplingBackend(context, activeItems);
        if (!resolved.isOverlay || resolved.backend.id === currentId) return null;
        if (typeof resolved.facet.canUpgradeFrom === "function") {
            return resolved.facet.canUpgradeFrom(currentId, { ...context, session, activeItems }) ? resolved : null;
        }
        return resolved;
    }

    /**
     * @param {string} backendId
     * @param {any} error
     * @param {Record<string, any> | null} [preparedOptions]
     */
    isFallbackSamplingError(backendId, error, preparedOptions = null) {
        const backend = this.registry.get(backendId);
        if (!backend || backend.activationMode !== "auto-overlay") return false;
        const checker = backend.facets.sampling?.isFallbackError;
        if (typeof checker === "function") return checker(error, preparedOptions) === true;
        const codes = backend.facets.sampling?.fallbackErrorCodes;
        return Array.isArray(codes) && !!error?.code && codes.includes(error.code);
    }

    /**
     * Lets the active session backend and allowed auto-overlays augment Live Watch status generically.
     * @param {Record<string, any>} status
     * @param {Record<string, any> | null} stats
     * @param {any} session
     * @param {{ activeBackendId?: string, intervalMs?: number }} [context]
     */
    augmentSamplingStatus(status, stats, session, context = {}) {
        const primary = this.activeBackend();
        const activeId = context.activeBackendId || primary.id;
        const activeBackend = this.getBackend(activeId) || primary;
        if (typeof activeBackend?.facets?.sampling?.augmentStatus === "function") {
            activeBackend.facets.sampling.augmentStatus(status, stats, session, context.intervalMs);
        }
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter(
                (overlay) =>
                    overlay.id !== activeBackend.id &&
                    this._isOverlayAllowedForPrimary(overlay, primary) &&
                    typeof overlay.facets?.sampling?.augmentPrimaryStatus === "function"
            );
        for (const overlay of overlays) {
            overlay.facets.sampling.augmentPrimaryStatus(status, stats, session, context);
        }
        return status;
    }

    /**
     * Returns optional backend-specific chart telemetry fields for chartValues payloads.
     * @param {string} backendId
     * @param {Record<string, any>} status
     */
    chartTelemetry(backendId, status) {
        const backend = this.getBackend(backendId);
        if (typeof backend?.facets?.sampling?.chartTelemetry === "function") {
            return backend.facets.sampling.chartTelemetry(status) || {};
        }
        return {};
    }

    /**
     * Allows eligible auto-overlay backends to adopt a connection prepared by the primary backend
     * (for example, when hardware identity was only discovered during probe preflight).
     * @param {any} primary
     * @param {Record<string, any>} preparedOptions
     * @param {Record<string, any>} [context]
     */
    async tryAdoptPreparedSampling(primary, preparedOptions, context = {}) {
        if (context.allowOverlay === false) return null;
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        const skipBackends = new Set(context.skipBackends || []);
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter(
                (backend) =>
                    !skipBackends.has(backend.id) &&
                    typeof backend.facets?.sampling?.tryAdoptPrepared === "function" &&
                    this._isOverlayAllowedForPrimary(backend, primary) &&
                    (!activeOps.has("rtt") || typeof backend.facets.rtt?.createTransport === "function") &&
                    this._isOverlayCompatible(backend, activeOps)
            );
        for (const overlay of overlays) {
            const adopted = await overlay.facets.sampling.tryAdoptPrepared(preparedOptions, context, primary);
            if (adopted) {
                return {
                    backend: overlay,
                    facet: overlay.facets.sampling,
                    isOverlay: true,
                    fallbackBackend: primary,
                    options: adopted.options,
                    fallbackStatus: adopted.fallbackStatus || null
                };
            }
        }
        return null;
    }

    /**
     * Allows eligible auto-overlay backends to adopt a temporary Agent sampling/write probe session
     * prepared by the primary backend.
     * @param {any} primary
     * @param {Record<string, any>} preparedOptions
     * @param {Record<string, any>} [context]
     */
    async tryAdoptPreparedTemporarySampling(primary, preparedOptions, context = {}) {
        if (context.allowOverlay === false) return null;
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        const skipBackends = new Set(context.skipBackends || []);
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter(
                (backend) =>
                    !skipBackends.has(backend.id) &&
                    typeof backend.facets?.sampling?.tryAdoptTemporary === "function" &&
                    this._isOverlayAllowedForPrimary(backend, primary) &&
                    this._isOverlayCompatible(backend, activeOps)
            );
        for (const overlay of overlays) {
            const adopted = await overlay.facets.sampling.tryAdoptTemporary(preparedOptions, context, primary);
            if (adopted?.options) {
                return {
                    backend: overlay,
                    facet: overlay.facets.sampling,
                    isOverlay: true,
                    fallbackBackend: primary,
                    options: adopted.options,
                    fallbackConnection: adopted.fallbackConnection || null,
                    isFallbackError: adopted.isFallbackError || null
                };
            }
        }
        return null;
    }

    /**
     * Allows eligible auto-overlay backends to adopt a standalone RTT session prepared by the primary backend.
     * @param {any} primary
     * @param {Record<string, any>} options
     * @param {Record<string, any>} [context]
     */
    async tryAdoptPreparedRtt(primary, options, context = {}) {
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter(
                (backend) =>
                    typeof backend.facets?.rtt?.tryAdoptPreparedOwnSession === "function" &&
                    this._isOverlayAllowedForPrimary(backend, primary) &&
                    this._isOverlayCompatible(backend, activeOps)
            );
        for (const overlay of overlays) {
            const adopted = await overlay.facets.rtt.tryAdoptPreparedOwnSession(options, context, primary);
            if (adopted?.options) {
                return {
                    backend: overlay,
                    facet: overlay.facets.rtt,
                    options: adopted.options,
                    isFallbackError: adopted.isFallbackError || null
                };
            }
        }
        return null;
    }

    /**
     * Runs a prepared target operation (e.g. chipInfo or fault) through eligible auto-overlay
     * backends in priority order, falling back to the primary backend's callback when no overlay applies.
     * @param {string} facetName
     * @param {any} primary
     * @param {Record<string, any>} preparedOptions
     * @param {{ task?: Function, fallback: Function, requireWrite?: boolean, assertLease?: Function, activeOperations?: string[], allowOverlay?: boolean }} handlers
     */
    async runWithPreparedTargetOverlay(facetName, primary, preparedOptions, handlers) {
        const { task, fallback, requireWrite = false, assertLease = () => {}, allowOverlay = true } = handlers;
        if (allowOverlay === false) return fallback();
        const activeOps = new Set(handlers.activeOperations || this.getActiveOperations());
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter(
                (backend) =>
                    typeof backend.facets?.[facetName]?.tryWithPreparedTarget === "function" &&
                    this._isOverlayAllowedForPrimary(backend, primary) &&
                    this._isOverlayCompatible(backend, activeOps)
            );
        if (!overlays.length) return fallback();
        let chain = () => fallback();
        for (let i = overlays.length - 1; i >= 0; i--) {
            const overlay = overlays[i];
            const next = chain;
            chain = () =>
                overlay.facets[facetName].tryWithPreparedTarget(preparedOptions, {
                    task,
                    fallback: next,
                    requireWrite,
                    assertLease
                });
        }
        return chain();
    }

    /**
     * Lets eligible auto-overlay backends refine a prepared temporary write connection identity
     * without coupling the primary backend directly to overlay implementations.
     * @param {any} primary
     * @param {Record<string, any>} preparedOptions
     * @param {Record<string, any>} [context]
     */
    async resolveTemporaryWriteOverlay(primary, preparedOptions, context = {}) {
        if (context.allowOverlay === false) return null;
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter(
                (backend) =>
                    typeof backend.facets?.sampling?.adoptTemporaryWriteConnection === "function" &&
                    this._isOverlayAllowedForPrimary(backend, primary) &&
                    this._isOverlayCompatible(backend, activeOps)
            );
        for (const overlay of overlays) {
            const adopted = await overlay.facets.sampling.adoptTemporaryWriteConnection(
                preparedOptions,
                context,
                primary
            );
            if (adopted) return adopted;
        }
        return null;
    }

    /**
     * Checks whether a prepared write connection identity was refined by an active/allowed overlay
     * and therefore requires a temporary probe session to resolve runtime identity before confirmation.
     * @param {any} identity
     * @param {Record<string, any>} [context]
     */
    isOverlayWriteIdentity(identity, context = {}) {
        if (!identity || typeof identity !== "object") return false;
        const primary = this.activeBackend();
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter(
                (backend) =>
                    typeof backend.facets?.sampling?.isOverlayWriteIdentity === "function" &&
                    this._isOverlayAllowedForPrimary(backend, primary) &&
                    this._isOverlayCompatible(backend, activeOps)
            );
        return overlays.some((overlay) => overlay.facets.sampling.isOverlayWriteIdentity(identity) === true);
    }

    /**
     * @param {string} [id]
     */
    resolveExternalBackend(id = "external-gdb") {
        const backend = this.registry.get(id);
        if (!backend || backend.activationMode !== "explicit-external") return null;
        return backend;
    }

    /**
     * Finds the explicit-external backend matching a launch/attach debug configuration.
     * @param {Record<string, any> | null | undefined} config
     */
    findExternalBackendForConfiguration(config) {
        if (!config || typeof config !== "object") return null;
        for (const backend of this.registry.listByActivationMode("explicit-external")) {
            if (backend.facets?.debug?.matchesConfiguration?.(config) === true) return backend;
        }
        return null;
    }

    /**
     * Finds the explicit-external backend owning an active VS Code debug session.
     * @param {any} session
     */
    findExternalBackendForSession(session) {
        if (!session) return null;
        for (const backend of this.registry.listByActivationMode("explicit-external")) {
            if (backend.facets?.debug?.matchesSession?.(session) === true) return backend;
        }
        return null;
    }

    /**
     * Checks whether a given feature is available on the matching explicit-external backend.
     * @param {string} feature
     * @param {{ session?: any, folder?: any, backendId?: string }} [context]
     */
    externalFeatureAvailable(feature, context = {}) {
        const backend =
            (context.session ? this.findExternalBackendForSession(context.session) : null) ||
            this.resolveExternalBackend(context.backendId);
        if (!backend) return false;
        const caps = backend.resolveCapabilities?.(context) || {};
        return caps[feature]?.state === "available";
    }

    /**
     * Collects normalized non-USB / wireless / network / serial endpoints discovered by registered backends.
     * @param {Record<string, any>} [context]
     */
    async discoverEndpoints(context = {}) {
        const primary = this.activeBackend();
        const generation = this.generation;
        const passive = Object.freeze({ activeBackendId: primary.id, readOnly: true, cwd: context.cwd });
        const eligible = this.registry.listWithFacet("discovery").filter((backend) => {
            const discovery = backend.facets.discovery;
            if (typeof discovery.discoverEndpoints !== "function") return false;
            if (backend.activationMode === "auto-overlay") return this._isOverlayAllowedForPrimary(backend, primary);
            return (
                backend.id === primary.id ||
                (backend.activationMode === "explicit-external" && discovery.staticEndpoints === true)
            );
        });
        const results = await Promise.all(
            eligible.map((backend) =>
                this._boundedDiscovery(backend, "discoverEndpoints", passive, context.contributorTimeoutMs)
            )
        );
        if (generation !== this.currentGeneration() || primary !== this.activeBackend()) return [];
        const endpoints = [];
        for (const [index, found] of results.entries()) {
            const backend = eligible[index];
            if (!Array.isArray(found)) continue;
            for (const item of found) {
                try {
                    endpoints.push({
                        backendId: backend.id,
                        ...normalizeEndpoint(item)
                    });
                } catch {
                    // Skip malformed endpoint candidates from a backend without breaking others.
                }
            }
        }
        return endpoints;
    }

    // A timeout cannot cancel an arbitrary adapter promise. Keep its slot occupied until
    // it settles, so repeated refreshes cannot accumulate jobs or reuse a stale result.
    async _boundedDiscovery(backend, method, context, timeoutMs) {
        const key = backend.id + ":" + method;
        if (this.pendingDiscovery.has(key)) return null;
        const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CONTRIBUTOR_TIMEOUT_MS;
        const job = Promise.resolve()
            .then(() => backend.facets.discovery[method](context))
            .catch(() => null)
            .finally(() => this.pendingDiscovery.delete(key));
        this.pendingDiscovery.set(key, job);
        let timer;
        const limit = new Promise((resolve) => {
            timer = this.clock.schedule(() => resolve(null), timeout);
            timer?.unref?.();
        });
        try {
            return await Promise.race([job, limit]);
        } finally {
            if (timer != null) this.clock.cancel(timer);
        }
    }

    /**
     * Collects passive (read-only, zero active probing) probe inventory for the active primary backend
     * and keeps inactive backend display cards separate from physical inventory.
     * @param {{
     *   systemInventory?: any,
     *   systemInventoryPromise?: Promise<any>,
     *   cwd?: string,
     *   contributorTimeoutMs?: number
     * }} [context]
     */
    async listPassiveProbes(context = {}) {
        const primary = this.activeBackend();
        const generation = this.generation;
        const passiveContext = Object.freeze({
            activeBackendId: primary.id,
            cwd: context.cwd,
            readOnly: true,
            systemInventory: context.systemInventory,
            systemInventoryPromise: context.systemInventoryPromise
        });
        let rawPrimary;
        if (typeof primary.facets?.discovery?.listPassiveProbes === "function") {
            rawPrimary = await Promise.resolve().then(() => primary.facets.discovery.listPassiveProbes(passiveContext));
        } else if (context.systemInventoryPromise) {
            const scanned = await context.systemInventoryPromise;
            rawPrimary = scanned?.inventory ?? scanned;
        } else {
            rawPrimary = context.systemInventory || { available: true, devices: [] };
        }
        const base = normalizePassiveInventory(rawPrimary, { backendId: primary.id, isPrimary: true });
        const existing = Array.isArray(base.devices) ? base.devices : [];
        const baseCards = Array.isArray(base.cards) ? [...base.cards] : [];
        const seen = new Set([...existing, ...baseCards].map((device) => device?.id).filter(Boolean));
        const extra = [...baseCards];
        const scanned = context.systemInventory || (await context.systemInventoryPromise?.catch(() => null));
        const contributorContext = Object.freeze({
            activeBackendId: primary.id,
            cwd: context.cwd,
            readOnly: true,
            systemInventory: passiveInventorySnapshot(scanned?.inventory ?? scanned)
        });
        const contributors = this.registry.listWithFacet("discovery").filter((backend) => {
            if (backend.id === primary.id) return false;
            if (backend.activationMode === "auto-overlay" && !this._isOverlayAllowedForPrimary(backend, primary))
                return false;
            return typeof backend.facets.discovery.listPassiveProbes === "function";
        });
        const results = await Promise.all(
            contributors.map(async (backend) => ({
                backend,
                contributed: await this._boundedDiscovery(
                    backend,
                    "listPassiveProbes",
                    contributorContext,
                    context.contributorTimeoutMs
                )
            }))
        );
        if (generation !== this.currentGeneration() || primary !== this.activeBackend())
            return { available: false, devices: [] };
        for (const { backend, contributed } of results) {
            if (!contributed) continue;
            for (const card of normalizePassiveInventory(contributed, { backendId: backend.id, isPrimary: false })) {
                if (seen.has(card.id)) continue;
                seen.add(card.id);
                extra.push(card);
            }
        }
        if (!extra.length) return base;
        return {
            ...base,
            cards: Object.freeze(extra)
        };
    }

    /**
     * Triggers explicit contributor discovery refreshes (e.g. user clicked sidebar Refresh)
     * through BackendRouter while respecting busy state, pending backend switches, and timeouts.
     * @param {{ contributorTimeoutMs?: number }} [context]
     */
    async refreshContributorDiscovery(context = {}) {
        const generation = this.observeConfiguration();
        const primary = this.activeBackend();
        if (this.isBusy() || this.requestedBackendId !== primary.id) return false;
        const activeOps = new Set(this.getActiveOperations());
        const contributors = this.registry.listWithFacet("discovery").filter((backend) => {
            if (backend.id === primary.id) return false;
            if (
                backend.activationMode === "auto-overlay" &&
                (!this._isOverlayAllowedForPrimary(backend, primary) || !this._isOverlayCompatible(backend, activeOps))
            ) {
                return false;
            }
            return typeof backend.facets?.discovery?.refreshDiscovery === "function";
        });
        if (!contributors.length) return false;
        const results = await Promise.all(
            contributors.map((backend) =>
                this._boundedDiscovery(backend, "refreshDiscovery", context, context.contributorTimeoutMs)
            )
        );
        if (generation !== this.currentGeneration() || primary !== this.activeBackend()) return false;
        return results.some((item) => item === true);
    }

    /**
     * Normalizes a single configuration value through registered backends that declare a normalizer.
     * @param {string} key
     * @param {any} value
     */
    normalizeSetting(key, value) {
        let current = value;
        for (const backend of this.registry.list()) {
            if (typeof backend.normalizeSetting === "function") {
                current = backend.normalizeSetting(key, current);
            }
        }
        return current;
    }

    /**
     * Runs semantic validation hooks declared by registered backends.
     * @param {Record<string, any>} settings
     * @param {string} [workspace]
     */
    validateSettings(settings, workspace) {
        for (const backend of this.registry.list()) {
            if (typeof backend.validateSettings === "function") {
                backend.validateSettings(settings, workspace);
            }
        }
    }

    /**
     * Computes a compact availability key across eligible sampling overlays so probe refreshes
     * know when overlay availability (e.g. a connected accelerator) changed.
     * @param {Record<string, any>} [context]
     */
    overlayAvailabilityKey(context = {}) {
        const primary = this.activeBackend();
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        const parts = [];
        for (const overlay of this.registry.listByActivationMode("auto-overlay")) {
            if (!overlay.facets.sampling) continue;
            if (!this._isOverlayAllowedForPrimary(overlay, primary)) continue;
            if (!this._isOverlayCompatible(overlay, activeOps)) continue;
            const available = Boolean(overlay.facets.sampling.isAvailable?.({ ...context, primaryBackend: primary }));
            if (available) parts.push(overlay.id);
        }
        return parts.join(",");
    }

    /**
     * @param {string} [backendId]
     */
    usesOpenOcdEnvironment(backendId = this.activeBackend().id) {
        const backend = this.registry.get(backendId);
        return backend?.usesOpenOcdEnvironment === true;
    }

    /**
     * @param {string} command
     * @param {Record<string, any>} [context]
     */
    hasConfigCommand(command, context = {}) {
        if (typeof command !== "string" || !command) return false;
        const backend = this.activeBackend();
        const fields = typeof backend.configFields === "function" ? backend.configFields(context) || [] : [];
        const matched = fields.find((field) => field?.selectCommand === command);
        if (!matched) return false;
        return typeof matched.onSelect === "function" || typeof backend.handleConfigCommand === "function";
    }

    /**
     * @param {string} command
     * @param {Record<string, any>} [context]
     */
    async handleConfigCommand(command, context = {}) {
        const backend = this.activeBackend();
        const fields = typeof backend.configFields === "function" ? backend.configFields(context) || [] : [];
        const matched = fields.find((field) => field?.selectCommand === command);
        if (!matched) {
            throw backendError("BACKEND_UNSUPPORTED", `Config command ${command} is not declared by ${backend.id}`);
        }
        if (typeof matched.onSelect === "function") return matched.onSelect(context);
        if (typeof backend.handleConfigCommand === "function") return backend.handleConfigCommand(command, context);
        throw backendError("BACKEND_UNSUPPORTED", `Backend ${backend.id} does not handle config command ${command}`);
    }

    /**
     * @param {string} command
     */
    getCommand(command) {
        if (typeof command !== "string" || !command) return null;
        return this.registry.getCommand?.(command) || null;
    }

    /**
     * @param {string} command
     * @param {...any} args
     */
    async handleCommand(command, ...args) {
        const entry = this.getCommand(command);
        if (!entry) {
            throw backendError("BACKEND_UNSUPPORTED", `Backend command ${command} is not registered`);
        }
        return entry.handler(...args);
    }

    /**
     * @param {string} [backendId]
     * @param {Record<string, any>} [context]
     */
    healthStatus(backendId = this.activeBackend().id, context = {}) {
        const backend = this.registry.get(backendId);
        if (!backend || typeof backend.checkHealth !== "function") return null;
        const status = backend.checkHealth(context);
        return status ? { backendId: backend.id, ...status } : null;
    }

    /**
     * @param {string} backendId
     * @param {string} action
     * @param {Record<string, any>} [context]
     */
    async handleHealthAction(backendId, action, context = {}) {
        const backend = this.registry.get(backendId || this.activeBackend().id);
        if (!backend || typeof backend.handleHealthAction !== "function") {
            throw backendError("BACKEND_UNSUPPORTED", `Backend ${backendId} does not support health actions`);
        }
        return backend.handleHealthAction(action, context);
    }
}

module.exports = {
    BackendRouter,
    DEFAULT_PRIMARY_BACKEND_ID,
    DEFAULT_SAMPLING_LIMITS,
    detectConnectedPickerBackends
};
